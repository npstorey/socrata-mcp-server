/**
 * The per-caller request rate (#110): its settings, the caller's address, the trusted client's
 * exemption, and the limiter's counting. The HTTP layer is driven in hosted-limits.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { sessionSettings } from '../utils/session-bounds.js';
import {
  CallerLimiter,
  DEFAULT_LIMITS,
  STATEMENT_URL,
  callerAddress,
  isTrustedClient,
  limitSettings,
  TRUSTED_CLIENT_HEADER,
  type LimitSettings
} from '../utils/caller-limits.js';

const ON: LimitSettings = { enabled: true, perMinute: 60, toolCallsPerMinute: 30, perDay: 1500, inFlight: 4 };
const REQUEST = { requests: 1, toolCalls: 0, countInFlight: false };
const TOOL_CALL = { requests: 1, toolCalls: 1, countInFlight: false };

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe('limitSettings', () => {
  it('is off by default, with the published numbers', () => {
    expect(limitSettings({})).toEqual({ enabled: false, perMinute: 60, toolCallsPerMinute: 30, perDay: 1500, inFlight: 4 });
  });

  it('is on only for CALLER_LIMITS=on', () => {
    expect(limitSettings({ CALLER_LIMITS: 'on' }).enabled).toBe(true);
    expect(limitSettings({ CALLER_LIMITS: 'ON ' }).enabled).toBe(true);
    expect(limitSettings({ CALLER_LIMITS: 'true' }).enabled).toBe(false);
    expect(limitSettings({ CALLER_LIMITS: 'off' }).enabled).toBe(false);
  });

  it('takes each number from the environment, and the default for a value that is not a positive whole number', () => {
    const env = {
      CALLER_LIMIT_PER_MINUTE: '5',
      CALLER_LIMIT_TOOL_CALLS_PER_MINUTE: '2',
      CALLER_LIMIT_PER_DAY: '100',
      CALLER_LIMIT_IN_FLIGHT: '1'
    };
    expect(limitSettings(env)).toMatchObject({ perMinute: 5, toolCallsPerMinute: 2, perDay: 100, inFlight: 1 });
    for (const bad of ['0', '-3', '2.5', 'many', '']) {
      expect(limitSettings({ CALLER_LIMIT_PER_MINUTE: bad }).perMinute).toBe(60);
    }
  });
});

describe('CallerLimiter', () => {
  it('admits 60 requests in a minute and refuses the 61st, with the seconds left in the minute', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    for (let i = 0; i < 60; i++) {
      expect(limiter.admit('a', REQUEST, ON).refusal).toBeUndefined();
      c.advance(500);
    }
    const { refusal } = limiter.admit('a', REQUEST, ON);
    expect(refusal?.limit).toBe('requests_per_minute');
    expect(refusal?.retryAfterSeconds).toBe(30);
    expect(refusal?.message).toMatch(/60 MCP requests a minute/);
    c.advance(30_000);
    expect(limiter.admit('a', REQUEST, ON).refusal).toBeUndefined();
  });

  it('admits 30 tool calls in a minute and refuses the 31st, while other requests still pass', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    for (let i = 0; i < 30; i++) expect(limiter.admit('a', TOOL_CALL, ON).refusal).toBeUndefined();
    const { refusal } = limiter.admit('a', TOOL_CALL, ON);
    expect(refusal?.limit).toBe('tool_calls_per_minute');
    expect(refusal?.message).toMatch(/30 tool calls a minute/);
    expect(refusal?.retryAfterSeconds).toBe(60);
    expect(limiter.admit('a', REQUEST, ON).refusal).toBeUndefined();
  });

  it('refuses the request past the day limit, with the seconds left in the day', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    const settings = { ...ON, perMinute: 10_000, perDay: 1500 };
    for (let i = 0; i < 1500; i++) expect(limiter.admit('a', REQUEST, settings).refusal).toBeUndefined();
    c.advance(60 * 60 * 1000);
    const { refusal } = limiter.admit('a', REQUEST, settings);
    expect(refusal?.limit).toBe('requests_per_day');
    expect(refusal?.message).toMatch(/1,500 MCP requests a day/);
    expect(refusal?.retryAfterSeconds).toBe(23 * 60 * 60);
  });

  it('refuses a fifth request in flight, admits one when another ends, and counts only what it is told to', () => {
    const limiter = new CallerLimiter(clock().now);
    const work = { requests: 1, toolCalls: 0, countInFlight: true };
    const releases = [1, 2, 3, 4].map(() => {
      const admitted = limiter.admit('a', work, ON);
      expect(admitted.refusal).toBeUndefined();
      return admitted.release;
    });
    const { refusal } = limiter.admit('a', work, ON);
    expect(refusal?.limit).toBe('in_flight');
    expect(refusal?.retryAfterSeconds).toBe(1);
    expect(refusal?.message).toMatch(/4 requests at once/);
    expect(limiter.admit('a', REQUEST, ON).refusal).toBeUndefined();
    releases[0]();
    releases[0]();
    expect(limiter.admit('a', work, ON).refusal).toBeUndefined();
    expect(limiter.admit('a', work, ON).refusal?.limit).toBe('in_flight');
  });

  it('says so when one request alone holds more messages than a limit allows, rather than to wait', () => {
    const limiter = new CallerLimiter(clock().now);
    const batch = limiter.admit('a', { requests: 61, toolCalls: 0, countInFlight: false }, ON).refusal;
    expect(batch?.limit).toBe('requests_per_minute');
    expect(batch?.message).toMatch(/send fewer at once/);
    expect(batch?.message).not.toMatch(/Try again/);
    const calls = limiter.admit('a', { requests: 31, toolCalls: 31, countInFlight: false }, ON).refusal;
    expect(calls?.limit).toBe('tool_calls_per_minute');
    expect(calls?.message).toMatch(/send fewer at once/);
  });

  it('does not count a refused request', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    const settings = { ...ON, perMinute: 2, perDay: 3 };
    limiter.admit('a', REQUEST, settings);
    limiter.admit('a', REQUEST, settings);
    for (let i = 0; i < 5; i++) expect(limiter.admit('a', REQUEST, settings).refusal?.limit).toBe('requests_per_minute');
    c.advance(60_000);
    expect(limiter.admit('a', REQUEST, settings).refusal).toBeUndefined();
  });

  it('counts each caller apart', () => {
    const limiter = new CallerLimiter(clock().now);
    const settings = { ...ON, perMinute: 1 };
    expect(limiter.admit('a', REQUEST, settings).refusal).toBeUndefined();
    expect(limiter.admit('a', REQUEST, settings).refusal).toBeDefined();
    expect(limiter.admit('b', REQUEST, settings).refusal).toBeUndefined();
  });

  it('forgets a caller whose windows have ended', () => {
    const c = clock();
    const limiter = new CallerLimiter(c.now);
    limiter.admit('a', REQUEST, ON);
    c.advance(24 * 60 * 60 * 1000 + 61_000);
    limiter.admit('b', REQUEST, ON);
    expect(limiter.size()).toBe(1);
  });
});

describe('callerAddress', () => {
  const req = (headers: Record<string, string>, remoteAddress = '10.0.0.9') => ({ headers, socket: { remoteAddress } });

  it('is the socket address when no header is named', () => {
    expect(callerAddress(req({ 'cf-connecting-ip': '203.0.113.5' }), {})).toBe('10.0.0.9');
  });

  it('is the named header when it is set, and the socket address when the request lacks it', () => {
    const env = { CLIENT_ADDRESS_HEADER: 'CF-Connecting-IP' };
    expect(callerAddress(req({ 'cf-connecting-ip': ' 203.0.113.5 ' }), env)).toBe('203.0.113.5');
    expect(callerAddress(req({}), env)).toBe('10.0.0.9');
  });

  it('counts an IPv6 address by its /64, and an IPv4-mapped address as IPv4', () => {
    expect(callerAddress(req({}, '2001:db8:1:2:3:4:5:6'), {})).toBe('2001:db8:1:2::/64');
    expect(callerAddress(req({}, '2001:db8:1:2:ffff::1'), {})).toBe('2001:db8:1:2::/64');
    expect(callerAddress(req({}, '2001:db8::1'), {})).toBe('2001:db8:0:0::/64');
    expect(callerAddress(req({}, '::ffff:203.0.113.5'), {})).toBe('203.0.113.5');
  });
});

describe('isTrustedClient', () => {
  const key = 'k'.repeat(40);

  it('trusts no request when no key is configured', () => {
    expect(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: '' }, {})).toBe(false);
    expect(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: key }, { TRUSTED_CLIENT_KEY: '' })).toBe(false);
  });

  it('trusts a request whose header matches the configured key, and no other', () => {
    const env = { TRUSTED_CLIENT_KEY: key };
    expect(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: key }, env)).toBe(true);
    expect(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: `${key}x` }, env)).toBe(false);
    expect(isTrustedClient({ [TRUSTED_CLIENT_HEADER]: '' }, env)).toBe(false);
    expect(isTrustedClient({}, env)).toBe(false);
  });
});

describe('the statement (HOSTED.md)', () => {
  const statement = readFileSync(new URL('../../HOSTED.md', import.meta.url), 'utf8');
  const row = (label: string, value: string) => new RegExp(`\\|\\s*${label}\\s*\\|\\s*${value}\\s*\\|`);

  it('publishes the numbers the code enforces', () => {
    expect(statement).toMatch(row('MCP requests a minute', String(DEFAULT_LIMITS.perMinute)));
    expect(statement).toMatch(row('of which `tools/call` a minute', String(DEFAULT_LIMITS.toolCallsPerMinute)));
    expect(statement).toMatch(row('MCP requests a day', DEFAULT_LIMITS.perDay.toLocaleString('en-US')));
    expect(statement).toMatch(row('Requests in flight at once', String(DEFAULT_LIMITS.inFlight)));
    const sessions = sessionSettings({});
    expect(statement).toMatch(row('A session closes after this long idle', `${sessions.idleMs / 60_000} minutes`));
    expect(statement).toMatch(row('Open sessions from one address', String(sessions.perCaller)));
    expect(statement).toMatch(row('Open sessions overall', String(sessions.overall)));
  });

  it('is the file the server and its refusals cite', () => {
    expect(STATEMENT_URL.endsWith('/blob/main/HOSTED.md')).toBe(true);
  });
});
