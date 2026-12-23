/**
 * Sessions are bounded per caller and overall, and expire when idle (#110). The store is driven
 * here with its own clock; hosted-limits.test.ts drives it through the HTTP app.
 */
import { describe, it, expect } from 'vitest';
import { SessionStore, sessionSettings, type SessionSettings } from '../utils/session-bounds.js';

const SETTINGS: SessionSettings = { idleMs: 30 * 60 * 1000, perCaller: 10, overall: 500 };

function setup(settings: Partial<SessionSettings> = {}) {
  let now = 1_000_000;
  const closed: string[] = [];
  const store = new SessionStore<string>(() => now);
  const s = { ...SETTINGS, ...settings };
  /** Reserve and promote one session, as an initialize does. */
  const open = (id: string, caller: string, trusted = false) => {
    const reserved = store.reserve(caller, trusted, id, async () => void closed.push(id), s);
    if ('refusal' in reserved) return reserved;
    store.promote(reserved.key, id);
    return reserved;
  };
  return { store, closed, settings: s, open, advance: (ms: number) => (now += ms) };
}

describe('sessionSettings', () => {
  it('defaults to 30 minutes idle, 10 per caller and 500 overall, each settable', () => {
    expect(sessionSettings({})).toEqual(SETTINGS);
    expect(sessionSettings({ SESSION_IDLE_SECONDS: '2', SESSIONS_PER_CALLER: '3', SESSIONS_MAX: '7' })).toEqual({
      idleMs: 2000,
      perCaller: 3,
      overall: 7
    });
    expect(sessionSettings({ SESSIONS_MAX: '0' }).overall).toBe(500);
  });
});

describe('SessionStore', () => {
  it('closes a session idle past the limit, and no longer finds it', () => {
    const t = setup();
    t.open('s1', 'a');
    t.advance(SETTINGS.idleMs - 1);
    expect(t.store.get('s1', t.settings)).toBe('s1');
    t.advance(SETTINGS.idleMs + 1);
    expect(t.store.get('s1', t.settings)).toBeUndefined();
    expect(t.closed).toEqual(['s1']);
    expect(t.store.count()).toBe(0);
  });

  it('never expires a session while a request on it is open', () => {
    const t = setup();
    t.open('s1', 'a');
    const end = t.store.begin('s1');
    t.advance(SETTINGS.idleMs * 3);
    t.store.sweep(t.settings);
    expect(t.closed).toEqual([]);
    end();
    end();
    t.advance(SETTINGS.idleMs + 1);
    t.store.sweep(t.settings);
    expect(t.closed).toEqual(['s1']);
  });

  it("closes a caller's longest-idle session when it opens one past its limit, and leaves other callers alone", () => {
    const t = setup({ perCaller: 2 });
    t.open('b1', 'b');
    t.open('a1', 'a');
    t.advance(10);
    t.open('a2', 'a');
    t.advance(10);
    t.store.get('a1', t.settings);
    t.advance(10);
    t.open('a3', 'a');
    expect(t.closed).toEqual(['a2']);
    expect(t.store.get('a2', t.settings)).toBeUndefined();
    expect(t.store.get('a1', t.settings)).toBe('a1');
    expect(t.store.get('b1', t.settings)).toBe('b1');
  });

  it('counts a session being opened toward its caller, so opening several at once stays bounded', () => {
    const t = setup({ perCaller: 2 });
    const first = t.store.reserve('a', false, 'p1', async () => void t.closed.push('p1'), t.settings);
    t.advance(10);
    t.store.reserve('a', false, 'p2', async () => void t.closed.push('p2'), t.settings);
    t.advance(10);
    t.store.reserve('a', false, 'p3', async () => void t.closed.push('p3'), t.settings);
    expect(t.closed).toEqual(['p1']);
    expect('key' in first && t.store.has(first.key)).toBe(false);
  });

  it('refuses a session past the caller limit when every one of its sessions is busy', () => {
    const t = setup({ perCaller: 1 });
    t.open('a1', 'a');
    t.store.begin('a1');
    const refused = t.open('a2', 'a');
    expect('refusal' in refused && refused.refusal.status).toBe(429);
    expect(t.closed).toEqual([]);
  });

  it('holds a trusted caller to the overall limit only', () => {
    const t = setup({ perCaller: 1, overall: 3 });
    t.open('w1', 'w', true);
    t.open('w2', 'w', true);
    expect(t.closed).toEqual([]);
    t.advance(10);
    t.open('a1', 'a');
    t.advance(10);
    t.open('w3', 'w', true);
    expect(t.closed).toEqual(['w1']);
  });

  it('closes the longest-idle session of any caller at the overall limit, and refuses when none is idle', () => {
    const t = setup({ overall: 2 });
    t.open('a1', 'a');
    t.advance(10);
    t.open('b1', 'b');
    t.advance(10);
    t.open('c1', 'c');
    expect(t.closed).toEqual(['a1']);
    t.store.begin('b1');
    t.store.begin('c1');
    const refused = t.open('d1', 'd');
    expect('refusal' in refused && refused.refusal).toMatchObject({ status: 503 });
    expect('refusal' in refused && refused.refusal.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('orders sessions used in the same millisecond by use, not by when they were opened (#127)', () => {
    const overall = setup({ overall: 2 });
    overall.open('a', 'a');
    overall.open('b', 'b');
    overall.store.get('a', overall.settings);
    overall.open('c', 'c');
    expect(overall.closed).toEqual(['b']);

    // The same at a caller's own limit, with the last use the end of a request.
    const own = setup({ perCaller: 2 });
    own.open('a', 'x');
    const end = own.store.begin('a');
    own.open('b', 'x');
    end();
    own.open('c', 'x');
    expect(own.closed).toEqual(['b']);
  });

  it('forgets a reservation that never became a session, without closing it twice', async () => {
    const t = setup();
    const reserved = t.store.reserve('a', false, 'p1', async () => void t.closed.push('p1'), t.settings);
    expect('key' in reserved).toBe(true);
    if ('key' in reserved) await t.store.close(reserved.key);
    if ('key' in reserved) await t.store.close(reserved.key);
    expect(t.closed).toEqual(['p1']);
    expect(t.store.count()).toBe(0);
  });

  it('counts only sessions that have an id', () => {
    const t = setup();
    t.open('s1', 'a');
    t.store.reserve('a', false, 'p', async () => {}, t.settings);
    expect(t.store.count()).toBe(1);
  });
});
