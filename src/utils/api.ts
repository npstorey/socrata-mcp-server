import axios, { AxiosError, AxiosRequestConfig, AxiosResponse } from 'axios';
import { McpError, ErrorCode } from './mcp-errors.js';
import { appTokenHeader, appTokenOnRedirect } from './app-token.js';
import { allowanceMs, callBudget, timeBounds, type CallBudget } from './call-budget.js';
import { summarizeRequest } from './log-summary.js';
import { appendLimit } from './soql-limit.js';
import { joinsStatements } from './soql-shape.js';
import { MIN_INTERVAL_ENV, minIntervalMs, retryAfterMs, takeTurn } from './portal-pacing.js';

// No default portal lives here. Every request names the portal of the call it serves: callers
// pass `baseUrl`, built from the domain their own call resolved (src/utils/portal-config.ts).
// This module used to snapshot DATA_PORTAL_URL at load as a fallback base URL — a second
// default-portal layer, read before src/index.ts had run dotenv.config() (server#63).
const MISSING_BASE_URL =
  'No portal base URL was given for this request; the caller must pass the base URL of the portal its call names.';

const DATASET_PATH_REGEX = /\/resource\/(\w{4}-\w{4})\.json$/i;
const DATASET_ID_REGEX = /(\w{4}-\w{4})/i;

// Retry configuration. How long a request and a tool call may take is in ./call-budget.ts (#79).
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1_000; // 1 second, doubles each retry
const RETRYABLE_STATUS_CODES = [429, 503, 502, 504];

// Bounds on one portal exchange (#77). Axios leaves both unbounded by default, so an answer was
// read into memory whatever its size: #75's redirect fetched a whole dataset (near 880 MB) and
// the hosted server restarted. 32 MiB holds 10,000 rows of the widest dataset measured (San
// Francisco's 311 cases at 1.77 KB a row, about 17.7 MB) with room to spare, and stops a
// whole-dataset answer early. A request body is a SoQL query; 1 MiB is far beyond a real one.
export const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
export const MAX_REQUEST_BYTES = 1024 * 1024;

// What axios 1.9.0 rejects with when a bound is passed (lib/adapters/http.js:339-341 and
// :556-563). Neither has an error code of its own, so the message is what identifies it.
const RESPONSE_TOO_LARGE = /maxContentLength size of \d+ exceeded/;
const REQUEST_TOO_LARGE = /Request body larger than maxBodyLength limit/;

function mebibytes(bytes: number): string {
  return `${bytes / (1024 * 1024)} MiB`;
}

function responseTooLarge(): McpError {
  return new McpError(
    ErrorCode.InvalidParams,
    `The portal's answer to this request passed ${mebibytes(MAX_RESPONSE_BYTES)}, this server's bound on one response, so it was stopped and nothing from it is returned. Ask for less: a lower limit, fewer columns (select), a narrower where, or an aggregate (group).`
  );
}

function requestTooLarge(): McpError {
  return new McpError(
    ErrorCode.InvalidParams,
    `This request's body is larger than ${mebibytes(MAX_REQUEST_BYTES)}, this server's bound on one request, so it was not sent. Shorten the query.`
  );
}

/**
 * The answer to a request that ran past its time (#79): a refusal that says the portal took too
 * long and how to ask for less, and one log line with the request's shape (`summarizeRequest`).
 * The request is not sent again: a query that ran 30 s runs as long the next time, and the old
 * retries held a call for about two minutes while the portal ran the same query four times.
 *
 * The refusal avoids the words the website's failure classifier reads as a timeout. The website
 * shows the model a category, not this text (civic-ai-tools-website src/lib/streaming.ts,
 * `describeToolFailureForLlm`): a timeout tells the model to report that the data could not be
 * retrieved, while a refusal tells it to make a differently formed request, which is what a
 * narrower query is. Other clients show the model this text.
 */
function tookTooLong(url: string, params: Record<string, unknown>, budget: CallBudget, waitedMs: number, allowedMs: number): McpError {
  const callMs = Date.now() - budget.start;
  console.error(`[Portal] Took too long: ${summarizeRequest(url, params)} waited_ms=${waitedMs} allowed_ms=${allowedMs} call_ms=${callMs}`);
  return new McpError(
    ErrorCode.InvalidParams,
    `The portal ${new URL(url).host} took too long to answer this request: this server waited ${Math.round(callMs / 1000)} s for it and stopped, and did not send it again, so nothing from it is returned. A narrower request may answer: a shorter date range in where, an aggregate (group with count(*)) instead of rows, fewer columns (select), or a smaller limit.`
  );
}

/**
 * The answer to a request that could not get a turn inside its call's limit
 * (./portal-pacing.ts): the operator asked for a gap between requests to this portal, and the
 * turns before the limit ends are already taken. Nothing was sent.
 */
function noTurnLeft(url: string, params: Record<string, unknown>, budget: CallBudget): McpError {
  const callMs = Date.now() - budget.start;
  console.error(`[Portal] No turn left: ${summarizeRequest(url, params)} interval_ms=${minIntervalMs()} call_ms=${callMs}`);
  return new McpError(
    ErrorCode.InvalidParams,
    `This server leaves at least ${minIntervalMs()} ms between its requests to ${new URL(url).host} (${MIN_INTERVAL_ENV}), and the turns left inside this call's limit are already taken by other requests, so this request was not sent and nothing from it is returned. Ask again in a few seconds.`
  );
}

/** Axios's `timeout` (silence) rejects with ECONNABORTED; the signal (total time) with ERR_CANCELED. */
function ranPastItsTime(e: unknown): boolean {
  return axios.isAxiosError(e) && (e.code === AxiosError.ECONNABORTED || e.code === AxiosError.ERR_CANCELED);
}

/**
 * Execute an axios request within its call's time (./call-budget.ts), and retry on transient
 * failures. Uses exponential backoff with jitter for 429/5xx responses. `params` are the request's
 * own, for the log line when it runs past its time. The app token goes on here, for the portals that
 * receive it (./app-token.ts).
 */
async function requestWithRetry<T>(config: AxiosRequestConfig, params: Record<string, unknown>): Promise<AxiosResponse<T>> {
  const budget = callBudget();
  let lastError: Error | undefined;

  const host = new URL(config.url!).host;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const turnWaitMs = takeTurn(host, budget.deadline);
    if (turnWaitMs === null) {
      if (lastError) break;
      throw noTurnLeft(config.url!, params, budget);
    }
    if (turnWaitMs > 0) {
      await new Promise(resolve => setTimeout(resolve, turnWaitMs));
    }
    const allowedMs = allowanceMs(budget);
    if (allowedMs <= 0) {
      if (lastError) break;
      throw tookTooLong(config.url!, params, budget, 0, 0);
    }
    const sentAt = Date.now();
    try {
      return await axios({
        ...config,
        headers: { ...config.headers, ...appTokenHeader(config.url!) },
        beforeRedirect: appTokenOnRedirect,
        ...timeBounds(allowedMs),
        maxContentLength: MAX_RESPONSE_BYTES,
        maxBodyLength: MAX_REQUEST_BYTES
      });
    } catch (e: unknown) {
      if (ranPastItsTime(e)) {
        throw tookTooLong(config.url!, params, budget, Date.now() - sentAt, allowedMs);
      }
      lastError = e instanceof Error ? e : new Error(String(e));

      if (attempt === MAX_RETRIES) break;

      // Only retry on retryable status codes
      const shouldRetry = axios.isAxiosError(e) && e.response && RETRYABLE_STATUS_CODES.includes(e.response.status);

      if (!shouldRetry) break;

      // Exponential backoff with jitter
      const backoff = INITIAL_BACKOFF_MS * Math.pow(2, attempt);

      // For 429 and 503, respect a Retry-After header (seconds or an HTTP date) if present
      let waitMs = backoff;
      const status = axios.isAxiosError(e) ? e.response?.status : undefined;
      if (axios.isAxiosError(e) && (status === 429 || status === 503)) {
        const asked = retryAfterMs(e.response?.headers['retry-after']);
        if (asked !== undefined) {
          waitMs = Math.max(asked, backoff);
        }
      }

      // Add jitter (0-25% of wait time)
      waitMs += Math.random() * waitMs * 0.25;

      // A retry is made only when its wait ends inside the call's time.
      if (Date.now() + waitMs >= budget.deadline) break;

      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }

  throw lastError!;
}

function buildSoda3Url(datasetId: string, baseUrl: string): string {
  if (!baseUrl) {
    throw new Error(MISSING_BASE_URL);
  }
  const trimmedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  return `${trimmedBase}/api/v3/views/${datasetId}/query.json`;
}

/**
 * The answer to a request a portal redirected and this server did not follow (#75): a refusal
 * naming where the portal points. A portal that has moved, as San Francisco's did from
 * data.sfgov.org to data.sf.gov, is then one call away. The new host is read from the portal's
 * own `Location` header, never from a list in this source.
 */
function redirectRefusal(response: AxiosResponse, requestUrl: string): McpError {
  const from = new URL(requestUrl).host;
  const answered = response.statusText ? `${response.status} ${response.statusText}` : `${response.status}`;
  const location = response.headers?.['location'];
  let to: string | undefined;
  if (typeof location === 'string' && location.length > 0) {
    try {
      to = new URL(location, requestUrl).host;
    } catch {
      to = undefined;
    }
  }
  if (to && to !== from) {
    return new McpError(
      ErrorCode.InvalidParams,
      `The portal ${from} answered this request with ${answered}, pointing to ${to}. This server does not follow a redirect on a data query; call again with domain "${to}".`
    );
  }
  return new McpError(
    ErrorCode.InvalidParams,
    `The portal ${from} answered this request with ${answered}${location ? `, pointing to ${location}` : ''}. This server does not follow a redirect on a data query.`
  );
}

function isDatasetPath(path: string): boolean {
  return DATASET_PATH_REGEX.test(path);
}

function extractDatasetId(path: string): string {
  const match = path.match(DATASET_ID_REGEX);
  if (!match) {
    throw new Error(`Unable to determine dataset identifier from path: ${path}`);
  }
  return match[1].toLowerCase();
}

// The page asked for is in the statement alone (LIMIT, OFFSET). SODA3 also takes a `page` object,
// and applies it to what the statement returns, so an offset sent both ways applied twice (#114).
function buildSoda3Payload(params: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};

  const sql = buildSoda3QueryString(params);
  if (sql) {
    payload.query = sql;
  }

  if (typeof params.format === 'string' && params.format.trim().length > 0) {
    payload.format = params.format.trim();
  }

  return payload;
}

/**
 * Portals that refused a data query for want of an app token (#96), by host. Every portal measured on
 * 2026-12-25 (New York City and State, Chicago, San Francisco) answers one without a token 403
 * `authentication_required`, and answers the same statement as a GET of /resource/<id>.json. So the
 * portal is asked that way instead, and from then on asked that way first. Emptied when it is full:
 * the cost is one refused request to a portal asked again.
 */
const refusesWithoutToken = new Set<string>();
const MAX_REMEMBERED_REFUSALS = 1_000;

/** For tests: forget which portals refused. */
export function forgetTokenRefusals(): void {
  refusesWithoutToken.clear();
}

function asksForAToken(e: unknown): boolean {
  return (
    axios.isAxiosError(e) &&
    e.response?.status === 403 &&
    (e.response.data as { code?: unknown } | undefined)?.code === 'authentication_required'
  );
}

/** A data query to a portal that receives no app token, on the path that takes one without it. */
async function queryWithoutToken<T>(datasetId: string, baseUrl: string, statement: string, params: Record<string, unknown>): Promise<T> {
  const url = `${baseUrl.replace(/\/$/, '')}/resource/${datasetId}.json`;
  // That path answers a UNION, INTERSECT or MINUS with a 500 or a bare 403.
  if (joinsStatements(statement)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `The portal ${new URL(url).host} answers a UNION, INTERSECT or MINUS only to a request with an app token, and this server sends it none, so nothing is returned. Send each part as its own query. (An operator can set SOCRATA_APP_TOKEN and name the portal in SOCRATA_APP_TOKEN_PORTALS.)`
    );
  }
  // As on the other data path, a redirect is refused and not followed (#75).
  const response = await requestWithRetry<T>({ method: 'get', url, params: { $query: statement }, maxRedirects: 0 }, params);
  return response.data;
}

function buildSoda3QueryString(params: Record<string, unknown>): string {
  if (typeof params.$query === 'string' && params.$query.trim().length > 0) {
    return params.$query.trim();
  }

  // A line comment in a clause ends with the clause, so that the next one is read.
  const clause = (keyword: string, given: unknown): string => {
    const text = typeof given === 'string' ? given.trim() : '';
    return text && ` ${keyword} ${text}${text.includes('--') ? '\n' : ''}`;
  };
  const search = typeof params.$q === 'string' ? params.$q.trim().replaceAll("'", "''") : '';

  const statement = [
    clause('SELECT', params.$select) || ' SELECT *',
    clause('WHERE', params.$where),
    clause('GROUP BY', params.$group),
    clause('HAVING', params.$having),
    clause('ORDER BY', params.$order),
    // The search phrase (#88). SEARCH stands after ORDER BY because the portal refuses it after WHERE
    // when a GROUP BY follows; it filters the rows before they are grouped either way.
    search && ` SEARCH '${search}'`
  ].join('').trim();

  const page = [
    isFiniteNumber(params.$limit) && `LIMIT ${params.$limit}`,
    isFiniteNumber(params.$offset) && `OFFSET ${params.$offset}`
  ].filter(Boolean).join(' ');

  return page ? appendLimit(statement, page) : statement;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Helper function to make API requests to Socrata SODA3 endpoints.
 *
 * `baseUrl` is required and has no default: it is the portal of the call being served. A call
 * without one throws here, before any request, and never falls back to the environment.
 */
export async function fetchFromSocrataApi<T>(path: string, params: Record<string, unknown> = {}, baseUrl: string): Promise<T> {
  if (!baseUrl) {
    throw new Error(MISSING_BASE_URL);
  }

  try {
    if (isDatasetPath(path)) {
      const datasetId = extractDatasetId(path);
      const url = buildSoda3Url(datasetId, baseUrl);
      const payload = buildSoda3Payload(params);
      const { host } = new URL(url);
      const withoutToken = Object.keys(appTokenHeader(url)).length === 0;

      if (withoutToken && refusesWithoutToken.has(host)) {
        return await queryWithoutToken<T>(datasetId, baseUrl, String(payload.query), params);
      }
      try {
        const response = await requestWithRetry<T>({
          method: 'post',
          url,
          data: payload,
          // Never follow a redirect on a data query (#75). Axios follows through follow-redirects,
          // which re-sends a POST answered 301 or 302 as a GET without its body, and on this
          // endpoint that GET asks for the whole dataset. A redirect is refused instead, naming
          // where the portal points (`redirectRefusal`). The GET paths below still follow.
          maxRedirects: 0,
          headers: { 'Content-Type': 'application/json' }
        }, params);
        return response.data;
      } catch (e: unknown) {
        if (!withoutToken || !asksForAToken(e)) throw e;
        if (refusesWithoutToken.size >= MAX_REMEMBERED_REFUSALS) refusesWithoutToken.clear();
        refusesWithoutToken.add(host);
        return await queryWithoutToken<T>(datasetId, baseUrl, String(payload.query), params);
      }
    }

    const trimmedBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
    const url = `${trimmedBase}${path}`;

    const response = await requestWithRetry<T>({
      method: 'get',
      url,
      params
    }, params);
    return response.data;
  } catch (e: unknown) {
    // A refusal made on the way (a request that ran past its time) goes out as it is. Each error
    // made here keeps axios's as its `cause`, which the log reads for the portal's status and the
    // network's error code (src/utils/log-summary.ts, `summarizeError`); a caller receives only
    // the message and the code, as before (#81).
    if (e instanceof McpError) {
      throw e;
    }
    if (axios.isAxiosError(e)) {
      const axiosError = e as AxiosError;

      if (RESPONSE_TOO_LARGE.test(axiosError.message)) {
        throw responseTooLarge();
      }
      if (REQUEST_TOO_LARGE.test(axiosError.message)) {
        throw requestTooLarge();
      }

      if (axiosError.response) {
        const status = axiosError.response.status;
        if (status >= 300 && status < 400) {
          throw redirectRefusal(axiosError.response, axiosError.config?.url ?? baseUrl);
        }
        if (status === 429) {
          throw new Error(
            `Rate limited by the data portal (HTTP 429). Too many requests — try again in a minute.`,
            { cause: e }
          );
        }
        throw new Error(
          `API request failed: ${status} - ${axiosError.response.statusText}\nData: ${JSON.stringify(axiosError.response.data)}`,
          { cause: e }
        );
      } else if (axiosError.request) {
        throw new Error(
          `API request failed: No response received. Message: ${axiosError.message}`,
          { cause: e }
        );
      } else {
        throw new Error(
          `API request setup failed: ${axiosError.message}`,
          { cause: e }
        );
      }
    }
    if (e instanceof Error) {
        throw new Error(`An unexpected error occurred: ${e.message}`, { cause: e });
    }
    throw new Error(`An unexpected and unknown error occurred: ${String(e)}`);
  }
}

/**
 * Common types for Socrata API responses
 */

// Dataset metadata in catalog listings
export interface DatasetMetadata {
  id: string;
  name: string;
  description?: string;
  datasetType?: string;
  category?: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

// Category information
export interface CategoryInfo {
  name: string;
  count: number;
}

// Tag information
export interface TagInfo {
  name: string;
  count: number;
}

// Column information
export interface ColumnInfo {
  name: string;
  dataTypeName: string;
  description?: string;
  fieldName: string;
  [key: string]: unknown;
}

// Portal metrics
export interface PortalMetrics {
  datasets: number;
  views: number;
  downloads?: number;
  apiCalls?: number;
  [key: string]: unknown;
}
