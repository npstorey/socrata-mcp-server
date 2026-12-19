/**
 * The hosted server for outside callers (#110), driven through the real HTTP app (`startApp`) on a
 * port of its own, with axios's adapter standing in for the portal:
 *
 * - over each per-caller limit, HTTP 429 with `Retry-After` and a JSON-RPC error that states the
 *   limit in words; under the limits, nothing changes; the limits are off unless switched on;
 * - a request carrying the trusted client's key is outside the per-caller limits;
 * - sessions are bounded per caller and overall, expire when idle, and an unknown session is 404;
 * - the cross-origin policy, the debug endpoint's counts, the statement's address at `/`;
 * - the client's name and version in the log, and no caller address or key in it.
 *
 * Settings are read per request, so each test sets the environment it needs. Each test calls as
 * its own caller (`x-test-caller`, named by CLIENT_ADDRESS_HEADER), so no count carries over.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import axios, { AxiosError, type AxiosAdapter, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { format } from 'node:util';
import { request as httpRequest, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { startApp } from '../index.js';

const PORTAL = 'portal.example.test';
const KEY = 'trusted-key-for-tests-0123456789abcdef';
const CLIENT = { name: 'hosted-test', version: '2.3.4' };

/** A catalog search the fake portal holds until `releaseSlow` is called. */
let releaseSlow: () => void = () => {};
let slow = false;
let slowStarted = false;

function answer(config: InternalAxiosRequestConfig, status: number, data: unknown): AxiosResponse {
  return { data, status, statusText: 'OK', headers: {}, config };
}
const fakePortal: AxiosAdapter = async (config) => {
  const url = new URL(config.url ?? '', config.baseURL);
  if (url.pathname.startsWith('/api/catalog/v1')) {
    if (slow) {
      slowStarted = true;
      await new Promise<void>((resolve) => (releaseSlow = resolve));
    }
    return answer(config, 200, { results: [], resultSetSize: 0 });
  }
  throw new AxiosError('not found', AxiosError.ERR_BAD_REQUEST, config, {}, answer(config, 404, { error: true }));
};

const logLines: string[] = [];
const LIMIT_ENV = [
  'CALLER_LIMITS',
  'CALLER_LIMIT_PER_MINUTE',
  'CALLER_LIMIT_TOOL_CALLS_PER_MINUTE',
  'CALLER_LIMIT_PER_DAY',
  'CALLER_LIMIT_IN_FLIGHT',
  'CLIENT_ADDRESS_HEADER',
  'TRUSTED_CLIENT_KEY',
  'SESSION_IDLE_SECONDS',
  'SESSIONS_PER_CALLER',
  'SESSIONS_MAX',
  'DATA_PORTAL_URL'
] as const;
const savedEnv = Object.fromEntries(LIMIT_ENV.map((name) => [name, process.env[name]]));
const savedAdapter = axios.defaults.adapter;
const restores: Array<() => void> = [];
const addedSignalHandlers: Array<[NodeJS.Signals, (...args: unknown[]) => void]> = [];
let server: HttpServer;
let base: string;

type Reply = { status: number; text: string; headers: Record<string, string | string[] | undefined> };

function send(method: string, path: string, headers: Record<string, string>, body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}${path}`, { method, agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

let nextId = 1;

/** One caller, with its own address and, optionally, the trusted client's key. */
function caller(address: string, extra: Record<string, string> = {}) {
  let session = '';
  const headers = (): Record<string, string> => ({
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': LATEST_PROTOCOL_VERSION,
    'x-test-caller': address,
    // As a proxy in front of the server would send it; the server must not log it.
    'x-forwarded-for': address,
    ...extra,
    ...(session ? { 'mcp-session-id': session } : {})
  });
  const rpc = (method: string, params?: Record<string, unknown>, id: number | undefined = nextId++) =>
    send('POST', '/mcp', headers(), JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, ...(params ? { params } : {}) }));
  return {
    get session() {
      return session;
    },
    set session(value: string) {
      session = value;
    },
    rpc,
    async init(): Promise<Reply> {
      session = '';
      const reply = await rpc('initialize', { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT });
      const id = reply.headers['mcp-session-id'];
      if (reply.status === 200 && typeof id === 'string') {
        session = id;
        await rpc('notifications/initialized', undefined, undefined);
      }
      return reply;
    },
    list: () => rpc('tools/list', {}),
    search: () => rpc('tools/call', { name: 'get_data', arguments: { type: 'catalog', domain: PORTAL, query: 'parks' } }),
    close: () => send('DELETE', '/mcp', headers())
  };
}

function rpcError(reply: Reply): { id: unknown; error: { code: number; message: string; data?: Record<string, unknown> } } {
  return JSON.parse(reply.text);
}

beforeAll(async () => {
  axios.defaults.adapter = fakePortal;
  for (const name of LIMIT_ENV) delete process.env[name];
  process.env.CLIENT_ADDRESS_HEADER = 'x-test-caller';
  for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
    const spy = vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logLines.push(format(...args)));
    restores.push(() => spy.mockRestore());
  }
  const before = { SIGTERM: process.listeners('SIGTERM'), SIGINT: process.listeners('SIGINT') };
  server = await startApp(0);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    for (const handler of process.listeners(signal)) {
      if (!before[signal].includes(handler)) addedSignalHandlers.push([signal, handler as (...args: unknown[]) => void]);
    }
  }
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

beforeEach(() => {
  for (const name of LIMIT_ENV) if (name !== 'CLIENT_ADDRESS_HEADER') delete process.env[name];
  slow = false;
  slowStarted = false;
});

afterAll(async () => {
  for (const [signal, handler] of addedSignalHandlers) process.removeListener(signal, handler);
  restores.forEach((restore) => restore());
  axios.defaults.adapter = savedAdapter;
  for (const name of LIMIT_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  server?.closeAllConnections();
  await new Promise((resolve) => server?.close(resolve));
});

describe('the per-caller request rate', () => {
  it('is off unless CALLER_LIMITS=on', async () => {
    process.env.CALLER_LIMIT_PER_MINUTE = '2';
    const c = caller('198.51.100.1');
    expect((await c.init()).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await c.list()).status).toBe(200);
  });

  it('answers the request past the per-minute limit with 429, Retry-After, and the limit in words', async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.CALLER_LIMIT_PER_MINUTE = '4';
    const c = caller('198.51.100.2');
    expect((await c.init()).status).toBe(200); // initialize and notifications/initialized: 2
    expect((await c.list()).status).toBe(200); // 3
    expect((await c.list()).status).toBe(200); // 4
    const refused = await c.rpc('tools/list', {}, 777);
    expect(refused.status).toBe(429);
    const retryAfter = Number(refused.headers['retry-after']);
    expect(Number.isInteger(retryAfter) && retryAfter >= 1 && retryAfter <= 60).toBe(true);
    const body = rpcError(refused);
    expect(body.id).toBe(777);
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toMatch(/4 MCP requests a minute/);
    expect(body.error.data).toMatchObject({ limit: 'requests_per_minute', retryAfterSeconds: retryAfter });

    // Another caller, under its limits, is unchanged.
    const other = caller('198.51.100.3');
    expect((await other.init()).status).toBe(200);
    expect((await other.list()).status).toBe(200);
  });

  it('answers the tool call past the tool-call limit with 429 while other requests pass', async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.CALLER_LIMIT_TOOL_CALLS_PER_MINUTE = '2';
    const c = caller('198.51.100.4');
    await c.init();
    expect((await c.search()).status).toBe(200);
    expect((await c.search()).status).toBe(200);
    const refused = await c.search();
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBeDefined();
    expect(rpcError(refused).error.message).toMatch(/2 tool calls a minute/);
    expect((await c.list()).status).toBe(200);
  });

  it('answers the request past the day limit with 429 and the time left in the day', async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.CALLER_LIMIT_PER_DAY = '3';
    const c = caller('198.51.100.5');
    await c.init();
    expect((await c.list()).status).toBe(200);
    const refused = await c.list();
    expect(refused.status).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(60);
    expect(rpcError(refused).error.message).toMatch(/3 MCP requests a day/);
  });

  it('answers a request past the in-flight limit with 429, and admits the next once one ends', async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.CALLER_LIMIT_IN_FLIGHT = '1';
    const c = caller('198.51.100.6');
    await c.init();
    slow = true;
    const pending = c.search();
    await vi.waitFor(() => expect(slowStarted).toBe(true), { timeout: 2000 });
    const refused = await c.list();
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBe('1');
    expect(rpcError(refused).error.message).toMatch(/1 request at once/);
    slow = false;
    releaseSlow();
    expect((await pending).status).toBe(200);
    expect((await c.list()).status).toBe(200);
  });

  it('exempts a request that carries the trusted client key, and no request with a wrong one', async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.CALLER_LIMIT_PER_MINUTE = '2';
    process.env.TRUSTED_CLIENT_KEY = KEY;
    const site = caller('198.51.100.7', { 'x-trusted-client-key': KEY });
    expect((await site.init()).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await site.list()).status).toBe(200);

    const pretender = caller('198.51.100.8', { 'x-trusted-client-key': 'not-the-key' });
    await pretender.init();
    expect((await pretender.list()).status).toBe(429);
  });
});

describe('sessions', () => {
  it('answers 404 for an unknown session id, and 400 for a request with none', async () => {
    const c = caller('198.51.100.20');
    c.session = 'f'.repeat(32);
    const unknown = await c.list();
    expect(unknown.status).toBe(404);
    expect(rpcError(unknown).error.code).toBe(-32001);
    c.session = '';
    expect((await c.list()).status).toBe(400);
  });

  it('expires a session left idle past the limit', async () => {
    process.env.SESSION_IDLE_SECONDS = '1';
    const c = caller('198.51.100.21');
    await c.init();
    expect((await c.list()).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect((await c.list()).status).toBe(404);
  });

  it("closes a caller's longest-idle session when it opens one past its limit", async () => {
    process.env.CALLER_LIMITS = 'on';
    process.env.SESSIONS_PER_CALLER = '2';
    const first = caller('198.51.100.22');
    const second = caller('198.51.100.22');
    const third = caller('198.51.100.22');
    await first.init();
    await second.init();
    await third.init();
    expect((await first.list()).status).toBe(404);
    expect((await second.list()).status).toBe(200);
    expect((await third.list()).status).toBe(200);
  });

  it('holds no caller to the per-caller cap while the limits are off, since behind a proxy all callers share an address', async () => {
    process.env.SESSIONS_PER_CALLER = '2';
    const opened = [caller('198.51.100.27'), caller('198.51.100.27'), caller('198.51.100.27')];
    for (const c of opened) expect((await c.init()).status).toBe(200);
    for (const c of opened) expect((await c.list()).status).toBe(200);
  });

  it('closes the longest-idle session overall at the overall limit', async () => {
    const [a, b, c] = ['198.51.100.23', '198.51.100.24', '198.51.100.25'].map((address) => caller(address));
    process.env.SESSIONS_MAX = '1';
    await a.init(); // closes every earlier test's sessions
    process.env.SESSIONS_MAX = '2';
    await b.init();
    await a.list();
    await c.init();
    expect((await b.list()).status).toBe(404);
    expect((await a.list()).status).toBe(200);
  });

  it('closes a session on DELETE', async () => {
    const c = caller('198.51.100.26');
    await c.init();
    expect((await c.close()).status).toBe(200);
    expect((await c.list()).status).toBe(404);
  });
});

describe('the surface around /mcp', () => {
  it('allows any origin, without credentials, and exposes the headers a browser client reads', async () => {
    const preflight = await send('OPTIONS', '/mcp', {
      origin: 'https://example.org',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type, mcp-session-id, mcp-protocol-version'
    });
    expect(preflight.headers['access-control-allow-origin']).toBe('*');
    expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

    const c = caller('198.51.100.30', { origin: 'https://example.org' });
    const init = await c.init();
    expect(init.headers['access-control-allow-origin']).toBe('*');
    expect(init.headers['access-control-allow-credentials']).toBeUndefined();
    const exposed = String(init.headers['access-control-expose-headers']).toLowerCase();
    for (const name of ['mcp-session-id', 'mcp-protocol-version', 'retry-after']) expect(exposed).toContain(name);
  });

  it('reports counts at /debug, never a session id or a setting', async () => {
    const c = caller('198.51.100.31');
    await c.init();
    const debug = await send('GET', '/debug', {});
    const body = JSON.parse(debug.text);
    expect(Object.keys(body).sort()).toEqual(['activeSessions', 'server']);
    expect(typeof body.activeSessions).toBe('number');
    expect(debug.text).not.toContain(c.session);
  });

  it('names the statement at /', async () => {
    const root = await send('GET', '/', {});
    expect(root.status).toBe(200);
    expect(root.text).toContain('https://github.com/npstorey/socrata-mcp-server/blob/main/HOSTED.md');
  });
});

describe('the log', () => {
  it("records the client's name and version at initialize and on each tool call, and no caller address or key", async () => {
    process.env.TRUSTED_CLIENT_KEY = KEY;
    const c = caller('203.0.113.77', { 'x-trusted-client-key': KEY });
    await c.init();
    await c.search();
    const label = `client=${CLIENT.name}/${CLIENT.version}`;
    expect(logLines.some((line) => line.includes('[Server - Initialize]') && line.includes(label))).toBe(true);
    expect(logLines.some((line) => line.includes('[Server] CallTool:') && line.includes(label))).toBe(true);
    const leaks = logLines.filter((line) => /198\.51\.100\.|203\.0\.113\.77/.test(line) || line.includes(KEY));
    expect(leaks).toEqual([]);
  });
});
