/** The portals a deployment is limited to (`ALLOWED_PORTALS`, src/utils/allowed-portals.ts, #64). */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleFetchTool, handleSearchTool, handleSocrataTool, SOCRATA_TOOLS } from '../tools/socrata-tools.js';
import { ErrorCode } from '../utils/mcp-errors.js';
import { documentCache } from '../utils/cache.js';
import { loopbackPortals, type LoopbackPortals } from './loopback-portals.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const LISTED = 'data.listed.example';
const ALSO = 'data.also-listed.example';
const OTHER = 'data.other.example';
const ID = 'abcd-1234';

let portals: LoopbackPortals;
beforeAll(async () => {
  portals = await loopbackPortals();
});
afterAll(() => portals.close());
beforeEach(() => {
  portals.reset();
  documentCache.clear();
  portals.answer = answer;
  vi.stubEnv('ALLOWED_PORTALS', `${LISTED}, ${ALSO.toUpperCase()} ,`);
  vi.stubEnv('DATA_PORTAL_URL', `https://${LISTED}`);
});
afterEach(() => vi.unstubAllEnvs());

function answer(url: string): { body: unknown } {
  if (url.includes('/api/catalog/')) return { body: { results: [] } };
  if (url.endsWith('/columns')) return { body: [] };
  return { body: url.includes('/api/views/') ? { name: 'A dataset', columns: [] } : [{ ':id': 'row-1', count: '1' }] };
}

const calls: Record<string, (domain: string) => Promise<unknown>> = {
  'get_data catalog': (domain) => handleSocrataTool({ type: 'catalog', domain, query: 'parks' }),
  'get_data metadata': (domain) => handleSocrataTool({ type: 'metadata', domain, dataset_id: ID }),
  'get_data query': (domain) => handleSocrataTool({ type: 'query', domain, dataset_id: ID, limit: 1 }),
  'get_data metrics': (domain) => handleSocrataTool({ type: 'metrics', domain, dataset_id: ID }),
  'get_data by its alias portal': (portal) => handleSocrataTool({ type: 'metadata', portal, dataset_id: ID }),
  'fetch dataset': (domain) => handleFetchTool({ id: `dataset:${domain}:${ID}` }),
  'fetch record': (domain) => handleFetchTool({ id: `record:${domain}:${ID}:row-1` }),
  'fetch URL': (domain) => handleFetchTool({ id: `https://${domain}/d/${ID}` }),
  'fetch URL of a record': (domain) => handleFetchTool({ id: `https://${domain}/d/${ID}?row_id=row-1` }),
  'fetch host and id': (domain) => handleFetchTool({ id: `${domain}:${ID}` })
};

describe.each(Object.entries(calls))('%s', (_name, call) => {
  it('a listed portal is answered, and any other is refused with nothing sent', async () => {
    await call(LISTED);
    await call(ALSO);
    expect(portals.seen.length).toBeGreaterThan(1);
    portals.seen.length = 0;

    const refusal = await call(OTHER).then(() => undefined, (e) => e);
    expect(refusal).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(refusal.message).toContain(`${LISTED}, ${ALSO}`);
    expect(misclassifyingWordsIn(refusal.message)).toEqual([]);
    expect(portals.seen).toEqual([]);
  });

  it.each([undefined, '', ' , '])('with no list ("%s") any portal is answered', async (list) => {
    vi.stubEnv('ALLOWED_PORTALS', list);
    await call(OTHER);
    expect(portals.seen.length).toBeGreaterThan(0);
  });
});

describe('what counts as the same portal', () => {
  it.each([
    [`sub.${LISTED}`], [`${LISTED}.other.example`], [`other-${LISTED}`], ['listed.example'],
    [`${LISTED}:8443`], [`${LISTED}@${OTHER}`], [`${OTHER}/${LISTED}`], [`${OTHER}#${LISTED}`], [`${LISTED}.`], ['not a host']
  ])('%s is another one', async (domain) => {
    await expect(calls['get_data metadata'](domain)).rejects.toThrow('limited to');
    expect(portals.seen).toEqual([]);
  });

  it('another port in a fetch address is another one, and a listed port is answered', async () => {
    const byAddress = () => handleFetchTool({ id: `https://${LISTED}:8443/d/${ID}` });
    await expect(byAddress()).rejects.toThrow('limited to');
    expect(portals.seen).toEqual([]);
    vi.stubEnv('ALLOWED_PORTALS', `${LISTED}:8443`);
    await byAddress();
    expect(portals.seen[0].url).toContain(`https://${LISTED}:8443/`);
  });

  it('capitals and the default port are the same one', async () => {
    await calls['get_data metadata']('Data.Listed.Example');
    await calls['get_data metadata'](`${LISTED}:443`);
    expect(portals.seen).toHaveLength(2);
  });

  it('an entry that is not a bare host matches nothing, so the list stays closed', async () => {
    vi.stubEnv('ALLOWED_PORTALS', `https://${LISTED},*`);
    await expect(calls['get_data metadata'](LISTED)).rejects.toThrow('limited to');
  });
});

describe('the default portal is held to the list', () => {
  const unnamed = [
    () => handleSearchTool({ query: 'parks' }),
    () => handleFetchTool({ id: ID }),
    () => handleFetchTool({ id: `${ID}:row-1` }),
    () => handleSocrataTool({ type: 'metadata', dataset_id: ID })
  ];
  it('listed, a call that names no portal is answered', async () => {
    for (const call of unnamed) await call();
    expect(portals.seen.length).toBeGreaterThan(3);
  });
  it('not listed, it is refused', async () => {
    vi.stubEnv('DATA_PORTAL_URL', `https://${OTHER}`);
    for (const call of unnamed) await expect(call()).rejects.toThrow('limited to');
    expect(portals.seen).toEqual([]);
  });
});

describe('a redirect', () => {
  const redirectTo = (host: string) => {
    portals.answer = (url) => (url.startsWith(`https://${LISTED}/`) ? { status: 302, location: `https://${host}/api/views/${ID}` } : answer(url));
  };
  it('to a portal outside the list is refused and not followed', async () => {
    redirectTo(OTHER);
    const refusal = await calls['get_data metadata'](LISTED).then(() => undefined, (e) => e);
    expect(refusal).toMatchObject({ code: ErrorCode.InvalidParams });
    expect(refusal.message).toContain('redirect');
    expect(portals.seen.map(({ url }) => new URL(url).host)).toEqual([LISTED]);
  });
  it('is not followed by the row count of metrics either', async () => {
    portals.answer = (url) => (url.includes('/resource/') ? { status: 302, location: `https://${OTHER}/resource/${ID}.json` } : answer(url));
    expect(await calls['get_data metrics'](LISTED)).toMatchObject({ rowCount: null });
    expect(portals.seen.some(({ url }) => url.includes(OTHER))).toBe(false);
  });
  it('of a data query names the list, not a portal that would be refused', async () => {
    portals.answer = () => ({ status: 301, location: `https://${OTHER}/api/v3/views/${ID}/query.json` });
    await expect(calls['get_data query'](LISTED)).rejects.toThrow('limited to');
    portals.answer = () => ({ status: 301, location: `https://${ALSO}/api/v3/views/${ID}/query.json` });
    await expect(calls['get_data query'](LISTED)).rejects.toThrow(`call again with domain "${ALSO}"`);
  });
  it('to a listed portal is followed', async () => {
    redirectTo(ALSO);
    expect(await calls['get_data metadata'](LISTED)).toMatchObject({ name: 'A dataset' });
  });
});

it('the advertised tools read the same with a list and without one', () => {
  const limited = JSON.stringify(SOCRATA_TOOLS);
  vi.stubEnv('ALLOWED_PORTALS', '');
  expect(JSON.stringify(SOCRATA_TOOLS)).toBe(limited);
});
