/**
 * The dataset id in a dataset's web address, as `fetch` reads it.
 *
 * A portal's address holds the dataset's title before its id, and a title can hold text shaped like an
 * id: "Automated-Traffic" holds `ated-Traf`, and "City-Jobs" is one whole. The id is a whole segment of
 * the path, and the last one shaped like it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { handleFetchTool } from '../tools/socrata-tools.js';
import { documentCache } from '../utils/cache.js';
import { loopbackPortals, type LoopbackPortals } from './loopback-portals.js';

const HOST = 'data.portal.example';
let portals: LoopbackPortals;
beforeAll(async () => {
  portals = await loopbackPortals();
});
afterAll(() => portals.close());
beforeEach(() => {
  portals.reset();
  documentCache.clear();
  portals.answer = (url) => ({ body: url.includes('/api/views/') ? { name: 'A dataset', columns: [] } : [{ ':id': 'row-1' }] });
});

describe('fetch by the address of a dataset', () => {
  it.each([
    '/Transportation/Automated-Traffic-Volume-Counts/7ym2-wayt',
    '/Transportation/Automated-Traffic-Volume-Counts/7ym2-wayt/about_data',
    '/City-Government/City-Jobs/7ym2-wayt',
    '/Data-Sets/City-Jobs/7ym2-wayt/data?no_mobile=true',
    '/dataset/Popular-Baby-Names/7ym2-wayt/',
    '/Housing/Rent-Escrow/7ym2-wayt',
    '/Grow/Trees/7ym2-wayt',
    '/dataset/7ym2-wayt',
    '/d/7YM2-WAYT',
    '/resource/7ym2-wayt.json',
    '/api/views/7ym2-wayt/rows.csv?accessType=DOWNLOAD'
  ])('%s', async (path) => {
    for (const id of [`https://${HOST}${path}`, `${HOST}${path}`]) {
      portals.seen.length = 0;
      await handleFetchTool({ id });
      expect(portals.seen.map(({ url }) => url)).toEqual([`https://${HOST}/api/views/7ym2-wayt`]);
    }
  });

  it.each(['/dataset/7ym2-wayt/row/row-1', '/dataset/Popular-Baby-Names/7ym2-wayt/row/abcd-1234', '/d/7ym2-wayt?row_id=row-1'])(
    'a record: %s',
    async (path) => {
      await handleFetchTool({ id: `https://${HOST}${path}` });
      expect(new Set(portals.seen.map(({ url }) => url))).toEqual(new Set([`https://${HOST}/api/v3/views/7ym2-wayt/query.json`]));
    }
  );

  it('an address that holds no dataset id is refused, and nothing is sent', async () => {
    await expect(handleFetchTool({ id: `https://${HOST}/Transportation/Automated-Traffic-Volume-Counts` })).rejects.toThrow('Unsupported fetch identifier');
    expect(portals.seen).toEqual([]);
  });
});
