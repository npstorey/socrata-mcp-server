/**
 * The portals that receive the app token (src/utils/app-token.ts): the default portal, and the
 * hosts SOCRATA_APP_TOKEN_PORTALS names. Every other portal is called without it.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { fetchFromSocrataApi } from '../utils/api.js';
import { handleFetchTool, handleSocrataTool, SOCRATA_TOOLS } from '../tools/socrata-tools.js';
import { loopbackPortals, type LoopbackPortals } from './loopback-portals.js';

const TOKEN = 'made-up-app-token';
const DEFAULT = 'data.default.example';
const LISTED = 'data.listed.example';
const ALSO_LISTED = 'data.also-listed.example';
const OTHER = 'data.other.example';
const VARIABLES = ['SOCRATA_APP_TOKEN', 'SOCRATA_APP_TOKEN_PORTALS', 'DATA_PORTAL_URL'] as const;

/** The two paths a request takes: a data query is a POST, and the rest are GETs. */
const PATHS = { POST: '/resource/abcd-1234.json', GET: '/api/views/abcd-1234' };

let portals: LoopbackPortals;
const saved = VARIABLES.map((name) => [name, process.env[name]] as const);

function set(name: (typeof VARIABLES)[number], value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

beforeAll(async () => {
  portals = await loopbackPortals();
});

afterAll(async () => {
  await portals.close();
  saved.forEach(([name, value]) => set(name, value));
});

beforeEach(() => {
  portals.reset();
  set('SOCRATA_APP_TOKEN', TOKEN);
  set('SOCRATA_APP_TOKEN_PORTALS', `${LISTED},${ALSO_LISTED}`);
  set('DATA_PORTAL_URL', `https://${DEFAULT}`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Case = { title: string; base: string; sent: boolean; list?: string | null; portal?: string | null };

const CASES: Case[] = [
  { title: 'the default portal', base: `https://${DEFAULT}`, sent: true },
  { title: 'a listed portal', base: `https://${LISTED}`, sent: true },
  { title: 'the second portal of the list', base: `https://${ALSO_LISTED}`, sent: true },
  { title: 'a portal that is not listed', base: `https://${OTHER}`, sent: false },
  { title: 'no list: the default portal', base: `https://${DEFAULT}`, list: null, sent: true },
  { title: 'no list: any other portal', base: `https://${LISTED}`, list: null, sent: false },
  { title: 'no default portal: a listed portal', base: `https://${LISTED}`, portal: null, sent: true },
  { title: 'neither setting', base: `https://${LISTED}`, list: null, portal: null, sent: false },
  { title: 'blank settings', base: `https://${LISTED}`, list: ' , ,', portal: ' ', sent: false },
  { title: 'a default portal set with a path, in capitals', base: `https://${DEFAULT}`, portal: 'https://Data.Default.Example/', sent: true },
  { title: 'a default portal set by its host alone', base: `https://${DEFAULT}`, portal: DEFAULT, sent: true },
  { title: 'a default portal on another port', base: `https://${DEFAULT}:8443`, portal: `https://${DEFAULT}:8443`, sent: false },
  { title: 'a longer name that ends with a listed one', base: `https://other-${LISTED}`, sent: false },
  { title: 'a name under a listed one', base: `https://sub.${LISTED}`, sent: false },
  { title: 'a longer name that starts with a listed one', base: `https://${LISTED}.other.example`, sent: false },
  { title: 'the name above a listed one', base: 'https://listed.example', sent: false },
  { title: 'a listed name as user-info before another host', base: `https://${LISTED}@${OTHER}`, sent: false },
  { title: 'a listed name and password as user-info before another host', base: `https://${LISTED}:443@${OTHER}`, sent: false },
  { title: 'a listed name after a backslash', base: `https://${OTHER}\\@${LISTED}`, sent: false },
  { title: 'a listed name in the query of another host', base: `https://${OTHER}/?${LISTED}`, sent: false },
  { title: 'the default port, written out', base: `https://${LISTED}:443`, sent: true },
  { title: 'another port', base: `https://${LISTED}:8443`, sent: false },
  { title: 'http', base: `http://${LISTED}`, sent: false },
  { title: 'http on port 443', base: `http://${LISTED}:443`, sent: false },
  { title: 'capitals in the request', base: 'https://DATA.Listed.Example', sent: true },
  { title: 'capitals in the list', base: `https://${LISTED}`, list: 'Data.LISTED.example', sent: true },
  { title: 'a trailing dot in the request', base: `https://${LISTED}.`, sent: false },
  { title: 'spaces and blank entries in the list', base: `https://${LISTED}`, list: ` ,, ${OTHER}.x , ${LISTED} ,`, sent: true },
  { title: 'a wildcard entry', base: `https://${LISTED}`, list: '*.listed.example,*', sent: false },
  { title: 'an entry that is a URL, not a hostname', base: `https://${LISTED}`, list: `https://${LISTED}`, sent: false }
];

describe('which portal receives the app token', () => {
  for (const [method, path] of Object.entries(PATHS)) {
    for (const { title, base, sent, list, portal } of CASES) {
      it(`${method}, ${title}: ${sent ? 'sent' : 'called without it'}`, async () => {
        if (list !== undefined) set('SOCRATA_APP_TOKEN_PORTALS', list ?? undefined);
        if (portal !== undefined) set('DATA_PORTAL_URL', portal ?? undefined);
        await expect(fetchFromSocrataApi(path, {}, base)).resolves.toEqual([]);
        expect(portals.seen.map(({ method, token }) => ({ method, token }))).toEqual([{ method, token: sent ? TOKEN : undefined }]);
      });
    }
  }

  it('no token set: no header, on a listed portal too', async () => {
    set('SOCRATA_APP_TOKEN', undefined);
    await fetchFromSocrataApi(PATHS.GET, {}, `https://${LISTED}`);
    expect(portals.seen[0].token).toBeUndefined();
  });
});

describe('a redirect is decided again, by the host it goes to', () => {
  const ROUTES: { title: string; hops: string[]; sent: boolean[] }[] = [
    { title: 'a listed portal to one that is not', hops: [`https://${LISTED}`, `https://${OTHER}`], sent: [true, false] },
    { title: 'the default portal to one that is not listed', hops: [`https://${DEFAULT}`, `https://${OTHER}`], sent: [true, false] },
    { title: 'a listed portal to a name under it', hops: [`https://${LISTED}`, `https://sub.${LISTED}`], sent: [true, false] },
    { title: 'a listed portal to its http address', hops: [`https://${LISTED}`, `http://${LISTED}`], sent: [true, false] },
    { title: 'a listed portal to another port', hops: [`https://${LISTED}`, `https://${LISTED}:8443`], sent: [true, false] },
    { title: 'a listed portal to another listed one', hops: [`https://${LISTED}`, `https://${ALSO_LISTED}`], sent: [true, true] },
    { title: 'a portal that is not listed to a listed one', hops: [`https://${OTHER}`, `https://${LISTED}`], sent: [false, true] },
    {
      title: 'two redirects, the second one away from the list',
      hops: [`https://${LISTED}`, `https://${ALSO_LISTED}`, `https://${OTHER}`],
      sent: [true, true, false]
    }
  ];

  for (const { title, hops, sent } of ROUTES) {
    it(`${title}: ${sent.map((s) => (s ? 'sent' : 'without')).join(', then ')}`, async () => {
      portals.answer = (url) => {
        const next = hops[hops.findIndex((hop) => url === `${hop}${PATHS.GET}`) + 1];
        return next ? { status: 302, location: `${next}${PATHS.GET}` } : {};
      };
      await fetchFromSocrataApi(PATHS.GET, {}, hops[0]);
      expect(portals.seen.map(({ url, token }) => [url, token])).toEqual(
        hops.map((hop, i) => [`${hop}${PATHS.GET}`, sent[i] ? TOKEN : undefined])
      );
    });
  }

  it('a redirect to a path of the same portal: sent, then sent', async () => {
    portals.answer = (url) => (url.endsWith('/moved') ? {} : { status: 302, location: '/moved' });
    await fetchFromSocrataApi(PATHS.GET, {}, `https://${LISTED}`);
    expect(portals.seen.map(({ url, token }) => [url, token])).toEqual([
      [`https://${LISTED}${PATHS.GET}`, TOKEN],
      [`https://${LISTED}/moved`, TOKEN]
    ]);
  });
});

describe('through the tools', () => {
  const catalog = { results: [] };
  const calls: Record<string, (domain: string) => Promise<unknown>> = {
    'get_data catalog': (domain) => handleSocrataTool({ type: 'catalog', domain, query: 'parks' }),
    'get_data metadata': (domain) => handleSocrataTool({ type: 'metadata', domain, dataset_id: 'abcd-1234' }),
    'get_data query': (domain) => handleSocrataTool({ type: 'query', domain, dataset_id: 'abcd-1234', limit: 1 }),
    'get_data metrics': (domain) => handleSocrataTool({ type: 'metrics', domain, dataset_id: 'abcd-1234' }),
    'fetch by dataset': (domain) => handleFetchTool({ id: `dataset:${domain}:abcd-1234` }),
    'fetch by URL': (domain) => handleFetchTool({ id: `https://${domain}/d/abcd-1234` })
  };
  const answer = (url: string) => {
    if (url.includes('/api/catalog/')) return { body: catalog };
    if (url.endsWith('/columns')) return { body: [] };
    return { body: url.includes('/api/views/') ? { id: 'abcd-1234', name: 'A dataset', columns: [] } : [{ count: '1' }] };
  };
  /** The row count of `metrics` is a request of its own, and has never carried the token. */
  const isMetricsCount = ({ method, url }: { method: string; url: string }) => method === 'GET' && url.includes('/resource/');

  for (const [name, call] of Object.entries(calls)) {
    it(`${name}: every request to a listed portal carries it, and none to another`, async () => {
      portals.answer = answer;
      await call(LISTED);
      const listed = portals.seen.splice(0);
      await call(OTHER);
      const other = portals.seen.splice(0);

      expect(listed.length).toBeGreaterThan(0);
      expect(listed.filter((r) => !isMetricsCount(r)).map((r) => r.token)).toEqual(listed.filter((r) => !isMetricsCount(r)).map(() => TOKEN));
      expect(listed.filter(isMetricsCount).map((r) => r.token)).toEqual(name === 'get_data metrics' ? [undefined] : []);
      expect(other.map((r) => r.url.replace(OTHER, LISTED))).toEqual(listed.map((r) => r.url));
      expect(other.map((r) => r.token)).toEqual(other.map(() => undefined));
    });
  }

  it('a reply, an error and a log line read the same for a listed portal and another', async () => {
    const text = async (domain: string, status: number) => {
      const lines: unknown[] = [];
      vi.spyOn(console, 'error').mockImplementation((...args) => void lines.push(args));
      portals.answer = (url) => (status === 200 ? answer(url) : { status, body: { message: 'refused' } });
      const outcome = await calls['get_data metadata'](domain).catch((error: Error) => error.message);
      return JSON.stringify([outcome, lines]).replaceAll(domain, '<portal>');
    };
    for (const status of [200, 403]) {
      expect(await text(OTHER, status)).toBe(await text(LISTED, status));
    }
  });

  it('the advertised tools read the same with the settings and without them', () => {
    const withSettings = JSON.stringify(SOCRATA_TOOLS);
    set('SOCRATA_APP_TOKEN', undefined);
    set('SOCRATA_APP_TOKEN_PORTALS', undefined);
    expect(JSON.stringify(SOCRATA_TOOLS)).toBe(withSettings);
  });
});
