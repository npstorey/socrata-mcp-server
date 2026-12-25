/**
 * A data query to a portal that receives no app token (#96).
 *
 * MEASURED 2026-12-25 on data.cityofnewyork.us, data.ny.gov, data.cityofchicago.org and data.sf.gov:
 * without a token, `POST /api/v3/views/<id>/query.json` answers 403 `authentication_required`, and
 * `GET /resource/<id>.json?$query=<statement>` answers the same statement's rows. A UNION there
 * answers 500.
 */
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchFromSocrataApi, forgetTokenRefusals } from '../utils/api.js';
import { documentCache } from '../utils/cache.js';
import { ErrorCode } from '../utils/mcp-errors.js';
import { handleFetchTool, handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const HOST = 'data.other.example';
const LISTED = 'data.listed.example';
const NEEDS_TOKEN = { code: 'authentication_required', error: true, message: 'This request must be authenticated or have an application token' };

type Sent = { method: string; url: string; statement: string; token: unknown; maxRedirects: unknown };
type Answer = { status?: number; data: unknown; headers?: Record<string, string> };

const savedAdapter = axios.defaults.adapter;
let sent: Sent[];
/** What each of the two paths answers. */
let soda3: (statement: string, token: unknown) => Answer;
let soda2: (statement: string) => Answer;

beforeEach(() => {
  sent = [];
  forgetTokenRefusals();
  documentCache.clear();
  vi.stubEnv('SOCRATA_APP_TOKEN', 'made-up-app-token');
  vi.stubEnv('SOCRATA_APP_TOKEN_PORTALS', LISTED);
  vi.stubEnv('DATA_PORTAL_URL', '');
  soda3 = (statement, token) => (token ? rowsFor(statement) : { status: 403, data: NEEDS_TOKEN });
  soda2 = rowsFor;
  axios.defaults.adapter = async (config: InternalAxiosRequestConfig) => {
    const get = config.method === 'get';
    const statement = get ? config.params.$query : JSON.parse(config.data).query;
    const token = config.headers.get('X-App-Token');
    sent.push({ method: config.method!, url: config.url!, statement, token, maxRedirects: config.maxRedirects });
    const { status = 200, data, headers = {} } = get ? soda2(statement) : soda3(statement, token);
    const response = { data, status, statusText: '', headers, config };
    if (status >= 300) throw new AxiosError(`status ${status}`, AxiosError.ERR_BAD_REQUEST, config, {}, response);
    return response;
  };
});
afterEach(() => {
  axios.defaults.adapter = savedAdapter;
  vi.unstubAllEnvs();
});

function rowsFor(statement: string): Answer {
  return { data: statement.startsWith('SELECT count(*)') ? [{ count: '7' }] : [{ boro: 'Queens' }] };
}
async function ask(args: Record<string, unknown>, domain = HOST): Promise<SearchResponse> {
  return (await handleSocrataTool(socrataToolZodSchema.parse({ type: 'query', domain, dataset_id: 'abcd-1234', ...args }))) as SearchResponse;
}
const paths = () => sent.map(({ method }) => method);

describe('a portal that refuses a data query without a token', () => {
  it('is asked the same statement through /resource, and the reply is the one a token would get', async () => {
    const args = { select: 'boro', where: "boro = 'Queens'", order: 'boro', q: "joe's", limit: 1, offset: 2 };
    const without = await ask(args);
    const [refused, ...asked] = sent.splice(0);
    const withToken = await ask(args, LISTED);

    expect(without).toEqual(withToken);
    expect(without).toMatchObject({ total_rows: 7, returned_rows: 1 });
    expect(refused).toMatchObject({ method: 'post', token: undefined });
    expect(asked.map(({ url }) => url)).toEqual(Array(2).fill(`https://${HOST}/resource/abcd-1234.json`));
    expect(asked.map(({ statement }) => statement)).toEqual(sent.map(({ statement }) => statement));
    expect(asked.every(({ token }) => token === undefined)).toBe(true);
    expect(sent.every(({ method, token }) => method === 'post' && token)).toBe(true);
  });

  it('is asked that way at once from then on; another portal is not', async () => {
    await ask({ query: 'SELECT boro' });
    await ask({ query: 'SELECT boro' });
    expect(paths()).toEqual(['post', 'get', 'get']);
    await ask({ query: 'SELECT boro' }, 'data.third.example');
    expect(paths().slice(3)).toEqual(['post', 'get']);
  });

  it('once the operator lists it, its queries carry the token again', async () => {
    await ask({ query: 'SELECT boro' });
    vi.stubEnv('SOCRATA_APP_TOKEN_PORTALS', HOST);
    await ask({ query: 'SELECT boro' });
    expect(sent.at(-1)).toMatchObject({ method: 'post', token: 'made-up-app-token' });
  });

  it('a redirect there is refused and not followed (#75)', async () => {
    soda2 = () => ({ status: 301, data: '', headers: { location: 'https://data.moved.example/resource/abcd-1234.json' } });
    await expect(ask({ query: 'SELECT boro' })).rejects.toThrow('call again with domain "data.moved.example"');
    expect(sent.at(-1)!.maxRedirects).toBe(0);
  });

  it('a UNION is refused with what to do, and is not sent there', async () => {
    const refusal = await ask({ query: 'SELECT boro UNION SELECT boro FROM @wxyz-5678' }).catch((e) => e);
    expect(refusal.code).toBe(ErrorCode.InvalidParams);
    expect(refusal.message).toContain('Send each part as its own query');
    expect(refusal.message).toContain('SOCRATA_APP_TOKEN_PORTALS');
    expect(misclassifyingWordsIn(refusal.message)).toEqual([]);
    const inside = 'SELECT boro JOIN (SELECT boro AS b FROM @wxyz-5678 UNION SELECT boro AS b FROM @wxyz-5678) AS t ON boro = @t.b';
    await expect(ask({ query: inside })).rejects.toThrow('Send each part as its own query');
    expect(paths()).toEqual(['post']);
    await ask({ query: "SELECT boro WHERE note = 'UNION'" });
    expect(paths()).toEqual(['post', 'get']);
  });

  it('fetch finds a record by its row id in a dataset with a column named id', async () => {
    soda2 = (statement) => ({ data: [{ ...(statement.includes(':*') ? { ':id': 'row-1' } : {}), id: '42' }] });
    await handleFetchTool({ id: `record:${HOST}:abcd-1234:row-1` });
    expect(sent.at(-1)!.statement).toBe("SELECT * WHERE :id = 'row-1' LIMIT 50000");
  });
});

describe('every other answer is left as it was', () => {
  it('a portal that answers without a token is asked once', async () => {
    soda3 = rowsFor;
    await ask({ query: 'SELECT boro' });
    expect(paths()).toEqual(['post']);
  });

  it.each([
    ['another 403', HOST, { status: 403, data: { code: 'permission_denied' } }],
    ['a 400', HOST, { status: 400, data: { code: 'soql.bad' } }],
    ['a token the portal does not accept', LISTED, { status: 403, data: NEEDS_TOKEN }]
  ])('%s is the error the caller gets', async (_label, domain, answer) => {
    soda3 = () => answer;
    await expect(fetchFromSocrataApi('/resource/abcd-1234.json', { $limit: 1 }, `https://${domain}`)).rejects.toThrow(String(answer.data.code));
    expect(paths()).toEqual(['post']);
  });
});
