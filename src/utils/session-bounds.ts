/**
 * Sessions of the HTTP transport, bounded per caller and overall, and expired when idle (#110).
 *
 *   idle limit          30 minutes   SESSION_IDLE_SECONDS (in seconds)
 *   sessions a caller   10           SESSIONS_PER_CALLER
 *   sessions overall    500          SESSIONS_MAX
 *
 * A session is idle when no request on it is open; its idle time runs from the end of its last
 * request. Opening a session past a caller's limit closes that caller's longest-idle session;
 * past the overall limit, the longest-idle session of any caller. The longest idle is the one whose
 * last use came first, counted by use, since two uses can share a millisecond (#127). When none is
 * idle, the new session is refused: 429 at the caller's limit, 503 at the overall limit. A trusted
 * client's sessions count toward the overall limit only. A session being opened is held under a key
 * of its own from the moment it is admitted, so sessions opened at once are counted.
 *
 * The overall limit and idle expiry apply in every deployment. The per-caller limit applies with
 * the request rate (CALLER_LIMITS=on, caller-limits.ts), because it needs each caller's own
 * address, which a deployment behind a proxy supplies in that same step; src/index.ts passes an
 * unbounded per-caller limit while the switch is off. Settings are read per call.
 */
import { positiveInt } from './caller-limits.js';

type Env = Record<string, string | undefined>;

export type SessionSettings = { idleMs: number; perCaller: number; overall: number };

export function sessionSettings(env: Env = process.env): SessionSettings {
  return {
    idleMs: positiveInt(env.SESSION_IDLE_SECONDS, 30 * 60) * 1000,
    perCaller: positiveInt(env.SESSIONS_PER_CALLER, 10),
    overall: positiveInt(env.SESSIONS_MAX, 500)
  };
}

export type SessionRefusal = { status: 429 | 503; retryAfterSeconds: number; message: string };

type Entry<T> = {
  value: T;
  caller: string;
  trusted: boolean;
  pending: boolean;
  /** When it was last used, for the idle limit. */
  lastUsed: number;
  /** Its place in the order of uses, for eviction. */
  use: number;
  active: number;
  close: () => Promise<void>;
};

const PENDING = 'pending:';

export class SessionStore<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private nextPending = 0;
  private uses = 0;

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Admit a session about to be opened, closing others as the bounds require. Returns the key it
   * is held under until `promote` gives it its session id, or the refusal to send.
   */
  reserve(
    caller: string,
    trusted: boolean,
    value: T,
    close: () => Promise<void>,
    settings: SessionSettings
  ): { key: string } | { refusal: SessionRefusal } {
    this.sweep(settings);
    if (!trusted) {
      const own = [...this.entries].filter(([, e]) => e.caller === caller && !e.trusted);
      if (own.length >= settings.perCaller) {
        const evictable = this.longestIdle(own, own.length - settings.perCaller + 1);
        if (!evictable) {
          return {
            refusal: {
              status: 429,
              retryAfterSeconds: 1,
              message: `Session limit: at most ${settings.perCaller} open sessions from one address, and all are in use. Close one (HTTP DELETE) or try again shortly.`
            }
          };
        }
        evictable.forEach((key) => void this.close(key));
      }
    }
    if (this.entries.size >= settings.overall) {
      const evictable = this.longestIdle([...this.entries], this.entries.size - settings.overall + 1);
      if (!evictable) {
        return {
          refusal: { status: 503, retryAfterSeconds: 5, message: 'Session limit: this server holds as many sessions as it can. Try again shortly.' }
        };
      }
      evictable.forEach((key) => void this.close(key));
    }
    const key = `${PENDING}${this.nextPending++}`;
    this.entries.set(key, { value, caller, trusted, pending: true, ...this.used(), active: 0, close });
    return { key };
  }

  /** Give a reserved session its id. */
  promote(key: string, sessionId: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    entry.pending = false;
    Object.assign(entry, this.used());
    this.entries.set(sessionId, entry);
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** The session's value, or undefined when it is unknown or idle past the limit (then it is closed). */
  get(sessionId: string, settings: SessionSettings): T | undefined {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.pending) return undefined;
    if (this.expired(entry, settings)) {
      void this.close(sessionId);
      return undefined;
    }
    Object.assign(entry, this.used());
    return entry.value;
  }

  /** Mark a request open on the session; the returned function ends it (safe to call twice). */
  begin(key: string): () => void {
    const entry = this.entries.get(key);
    if (!entry) return () => {};
    entry.active += 1;
    Object.assign(entry, this.used());
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      entry.active = Math.max(0, entry.active - 1);
      Object.assign(entry, this.used());
    };
  }

  /** Remove a session or reservation and close it, once. */
  async close(key: string): Promise<void> {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    await entry.close();
  }

  /** Close every session idle past the limit. */
  sweep(settings: SessionSettings): void {
    for (const [key, entry] of this.entries) {
      if (!entry.pending && this.expired(entry, settings)) void this.close(key);
    }
  }

  /** Open sessions with an id. */
  count(): number {
    let n = 0;
    for (const entry of this.entries.values()) if (!entry.pending) n += 1;
    return n;
  }

  /** Every key held, sessions and reservations. */
  keys(): string[] {
    return [...this.entries.keys()];
  }

  /** What a use sets on a session. */
  private used(): Pick<Entry<T>, 'lastUsed' | 'use'> {
    return { lastUsed: this.now(), use: ++this.uses };
  }

  private expired(entry: Entry<T>, settings: SessionSettings): boolean {
    return entry.active === 0 && this.now() - entry.lastUsed > settings.idleMs;
  }

  /** The `n` longest-idle keys among `candidates`, or undefined when fewer than `n` are idle. */
  private longestIdle(candidates: Array<[string, Entry<T>]>, n: number): string[] | undefined {
    const idle = candidates.filter(([, e]) => e.active === 0).sort(([, a], [, b]) => a.use - b.use);
    return idle.length >= n ? idle.slice(0, n).map(([key]) => key) : undefined;
  }
}
