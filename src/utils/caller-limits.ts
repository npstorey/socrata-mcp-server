/**
 * The per-caller request rate for the hosted HTTP transport (#110).
 *
 * A caller is a network address (an IPv6 address by its /64), read from the header the deployment
 * names in CLIENT_ADDRESS_HEADER, else from the socket. The limits, published in HOSTED.md:
 *
 *   MCP requests a minute          60   CALLER_LIMIT_PER_MINUTE
 *   of which tool calls a minute   30   CALLER_LIMIT_TOOL_CALLS_PER_MINUTE
 *   MCP requests a day          1,500   CALLER_LIMIT_PER_DAY
 *   requests in flight at once      4   CALLER_LIMIT_IN_FLIGHT
 *
 * They apply only when CALLER_LIMITS=on, so a deployment beside its own application is not limited
 * unless it asks to be. Every setting is read per request, so a dashboard change applies at the
 * next restart with no code change. A request carrying TRUSTED_CLIENT_KEY in the
 * `x-trusted-client-key` header is outside these limits; with no key configured, none is.
 *
 * Windows are fixed: a caller's minute starts at its first request in that minute, and its day at
 * its first request that day. A refused request is not counted. Counts are held in memory only;
 * an address is never written to the log.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const STATEMENT_URL = 'https://github.com/npstorey/socrata-mcp-server/blob/main/HOSTED.md';
export const TRUSTED_CLIENT_HEADER = 'x-trusted-client-key';

type Env = Record<string, string | undefined>;

export type LimitSettings = {
  enabled: boolean;
  perMinute: number;
  toolCallsPerMinute: number;
  perDay: number;
  inFlight: number;
};

export const DEFAULT_LIMITS = { perMinute: 60, toolCallsPerMinute: 30, perDay: 1500, inFlight: 4 } as const;

/** A positive whole number from the environment, or the default. */
export function positiveInt(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^\s*\d+\s*$/.test(value)) return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function limitSettings(env: Env = process.env): LimitSettings {
  return {
    enabled: (env.CALLER_LIMITS ?? '').trim().toLowerCase() === 'on',
    perMinute: positiveInt(env.CALLER_LIMIT_PER_MINUTE, DEFAULT_LIMITS.perMinute),
    toolCallsPerMinute: positiveInt(env.CALLER_LIMIT_TOOL_CALLS_PER_MINUTE, DEFAULT_LIMITS.toolCallsPerMinute),
    perDay: positiveInt(env.CALLER_LIMIT_PER_DAY, DEFAULT_LIMITS.perDay),
    inFlight: positiveInt(env.CALLER_LIMIT_IN_FLIGHT, DEFAULT_LIMITS.inFlight)
  };
}

type Headers = Record<string, string | string[] | undefined>;

function headerValue(headers: Headers, name: string): string | undefined {
  const value = headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

/** An address as the caller's key: IPv4 as it is, IPv4-mapped IPv6 as IPv4, IPv6 by its /64. */
function addressKey(raw: string): string {
  const address = raw.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  if (isIP(address) !== 6) return address.slice(0, 64);
  const [head, tail = ''] = address.split('::');
  const left = head ? head.split(':') : [];
  const right = address.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = address.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  return `${groups
    .slice(0, 4)
    .map((g) => g.toLowerCase().replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** The caller's address: the header CLIENT_ADDRESS_HEADER names, when set and present, else the socket's. */
export function callerAddress(req: { headers: Headers; socket?: { remoteAddress?: string } }, env: Env = process.env): string {
  const name = (env.CLIENT_ADDRESS_HEADER ?? '').trim();
  const fromHeader = name ? headerValue(req.headers, name)?.trim() : undefined;
  return addressKey(fromHeader || req.socket?.remoteAddress || 'unknown');
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** True when TRUSTED_CLIENT_KEY is set and the request's header carries exactly it. */
export function isTrustedClient(headers: Headers, env: Env = process.env): boolean {
  const key = env.TRUSTED_CLIENT_KEY ?? '';
  const sent = headerValue(headers, TRUSTED_CLIENT_HEADER) ?? '';
  if (key === '' || sent === '') return false;
  return timingSafeEqual(digest(key), digest(sent));
}

export type LimitName = 'requests_per_minute' | 'tool_calls_per_minute' | 'requests_per_day' | 'in_flight';
export type Refusal = { limit: LimitName; retryAfterSeconds: number; message: string };
export type Work = { requests: number; toolCalls: number; countInFlight: boolean };

type Counts = { minuteStart: number; minute: number; tools: number; dayStart: number; day: number; inFlight: number };

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const SWEEP_EVERY = MINUTE;
const MAX_CALLERS = 100_000;

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}

function refusal(limit: LimitName, retryAfterSeconds: number, settings: LimitSettings, tooBig = false): Refusal {
  const rule = {
    requests_per_minute: `at most ${plural(settings.perMinute, 'MCP request', 'MCP requests')} a minute`,
    tool_calls_per_minute: `at most ${plural(settings.toolCallsPerMinute, 'tool call', 'tool calls')} a minute`,
    requests_per_day: `at most ${plural(settings.perDay, 'MCP request', 'MCP requests')} a day`,
    in_flight: `at most ${plural(settings.inFlight, 'request', 'requests')} at once`
  }[limit];
  const wait = plural(retryAfterSeconds, 'second', 'seconds');
  const next = tooBig ? 'This one request holds more messages than that; send fewer at once.' : `Try again in ${wait}.`;
  return {
    limit,
    retryAfterSeconds,
    message: `Rate limit: this server answers ${rule} from one address. ${next} Limits: ${STATEMENT_URL}`
  };
}

export class CallerLimiter {
  private readonly callers = new Map<string, Counts>();
  private lastSweep: number;

  constructor(private readonly now: () => number = Date.now) {
    this.lastSweep = now();
  }

  /**
   * Count one HTTP request of `work.requests` MCP messages, `work.toolCalls` of them tool calls.
   * Refused: nothing is counted. Admitted with `countInFlight`: the caller holds one of its
   * in-flight places until `release` (safe to call more than once).
   */
  admit(caller: string, work: Work, settings: LimitSettings): { refusal?: Refusal; release: () => void } {
    const now = this.now();
    this.sweep(now);
    let counts = this.callers.get(caller);
    if (!counts) {
      counts = { minuteStart: now, minute: 0, tools: 0, dayStart: now, day: 0, inFlight: 0 };
      this.callers.set(caller, counts);
    }
    if (now - counts.dayStart >= DAY) Object.assign(counts, { dayStart: now, day: 0 });
    if (now - counts.minuteStart >= MINUTE) Object.assign(counts, { minuteStart: now, minute: 0, tools: 0 });

    const secondsLeft = (start: number, span: number) => Math.max(1, Math.ceil((start + span - now) / 1000));
    const none = () => {};
    if (counts.day + work.requests > settings.perDay) {
      const tooBig = work.requests > settings.perDay;
      return { refusal: refusal('requests_per_day', secondsLeft(counts.dayStart, DAY), settings, tooBig), release: none };
    }
    if (counts.minute + work.requests > settings.perMinute) {
      const tooBig = work.requests > settings.perMinute;
      return { refusal: refusal('requests_per_minute', secondsLeft(counts.minuteStart, MINUTE), settings, tooBig), release: none };
    }
    if (work.toolCalls > 0 && counts.tools + work.toolCalls > settings.toolCallsPerMinute) {
      const tooBig = work.toolCalls > settings.toolCallsPerMinute;
      return { refusal: refusal('tool_calls_per_minute', secondsLeft(counts.minuteStart, MINUTE), settings, tooBig), release: none };
    }
    if (work.countInFlight && counts.inFlight >= settings.inFlight) {
      return { refusal: refusal('in_flight', 1, settings), release: none };
    }

    counts.day += work.requests;
    counts.minute += work.requests;
    counts.tools += work.toolCalls;
    if (!work.countInFlight) return { release: none };
    counts.inFlight += 1;
    const held = counts;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        held.inFlight = Math.max(0, held.inFlight - 1);
      }
    };
  }

  /** Callers being tracked. */
  size(): number {
    return this.callers.size;
  }

  /**
   * Forget callers whose day has ended and who hold nothing in flight. At MAX_CALLERS, forget the
   * oldest days first, down to 90% of it, so a full table is not sorted again on every new caller.
   */
  private sweep(now: number): void {
    if (now - this.lastSweep < SWEEP_EVERY && this.callers.size < MAX_CALLERS) return;
    this.lastSweep = now;
    for (const [caller, counts] of this.callers) {
      if (counts.inFlight === 0 && now - counts.dayStart >= DAY) this.callers.delete(caller);
    }
    if (this.callers.size < MAX_CALLERS) return;
    const idle = [...this.callers].filter(([, c]) => c.inFlight === 0).sort(([, a], [, b]) => a.dayStart - b.dayStart);
    for (const [caller] of idle.slice(0, this.callers.size - Math.floor(MAX_CALLERS * 0.9))) this.callers.delete(caller);
  }
}
