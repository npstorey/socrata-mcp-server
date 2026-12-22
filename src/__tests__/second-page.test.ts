/**
 * The offset of a data query applies once (#114).
 *
 * MEASURED 2026-12-21 against a public portal: `limit: 2, offset: 2` returned no rows of 74,728,
 * and the same query as full SoQL (`LIMIT 2 OFFSET 2`) returned 2. The parameter form also sent a
 * `page` object worked out from the same offset, and the portal took page 2 of a result that
 * `LIMIT` had already cut to one page.
 *
 * The stub portal here does the same: it applies `LIMIT` and `OFFSET`, then `page` when one is sent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSocrataTool } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { retrieveDocuments } from '../tools/document-retrieval.js';
import { documentCache } from '../utils/cache.js';
import { installStubPortal, isRowCount, type DataQueryBody } from './stub-portal.js';

const DOMAIN = 'portal.example.test';
const DATASET = 'abcd-1234';
const ROWS = Array.from({ length: 25 }, (_, i) => ({ number: String(i) }));

function answerLikeThePortal(body: DataQueryBody): unknown[] {
  if (isRowCount(body)) return [{ count: String(ROWS.length) }];
  const limit = Number(/ LIMIT (\d+)/.exec(body.query)?.[1] ?? ROWS.length);
  const offset = Number(/ OFFSET (\d+)/.exec(body.query)?.[1] ?? 0);
  const rows = ROWS.slice(offset, offset + limit);
  if (!body.page) return rows;
  const start = (body.page.pageNumber - 1) * body.page.pageSize;
  return rows.slice(start, start + body.page.pageSize);
}

describe('a page past the first returns its rows', () => {
  let portal: ReturnType<typeof installStubPortal>;

  beforeEach(() => {
    documentCache.clear();
    portal = installStubPortal(answerLikeThePortal);
  });
  afterEach(() => portal.restore());

  const page = (args: Record<string, unknown>) =>
    handleSocrataTool({ type: 'query', domain: DOMAIN, dataset_id: DATASET, ...args }) as Promise<SearchResponse>;
  const numbers = (rows: Array<{ number: string }>) => rows.map((row) => Number(row.number));

  it('limit 10 with offset 10 returns rows 10 to 19', async () => {
    const reply = await page({ limit: 10, offset: 10 });
    expect(numbers(reply.data)).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('an offset that is not a multiple of the limit returns the rows from it', async () => {
    const reply = await page({ limit: 10, offset: 3 });
    expect(numbers(reply.data)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('"all" from an offset returns every row that remains', async () => {
    const reply = await page({ limit: 'all', offset: 20 });
    expect(numbers(reply.data)).toEqual([20, 21, 22, 23, 24]);
  });

  it('a record named by its position (row_N) is found', async () => {
    const documents = await retrieveDocuments({ ids: ['row_7'], datasetId: DATASET, domain: DOMAIN });
    expect(documents).toEqual([{ number: '7' }]);
  });

  it('the offset reaches the portal once: in the statement, with no page object', async () => {
    await page({ limit: 2, offset: 2 });
    expect(portal.bodies).toEqual([
      { query: 'SELECT count(*) LIMIT 1' },
      { query: 'SELECT * LIMIT 2 OFFSET 2' }
    ]);
  });
});
