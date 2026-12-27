/**
 * The total of a dataset that has a column named `count` (#129).
 *
 * MEASURED 2026-12-25 on data.ny.gov (`sayj-mze2`, which has columns `date`, `mode` and `count`): the
 * portal names the answer to `SELECT count(*)` after the function, and adds a number when the dataset
 * has a column of that name, so the count arrives as `count_1`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { installStubPortal, isRowCount } from './stub-portal.js';

let portal: ReturnType<typeof installStubPortal>;
/** What the portal answers a count with, and the rows it answers a query with. */
let counted: Record<string, unknown>[];
let rows: Record<string, unknown>[];

beforeEach(() => {
  rows = [{ mode: 'Subway', count: '3012345' }, { mode: 'Bus', count: '1250020' }];
  portal = installStubPortal((body) => (isRowCount(body) ? counted : rows));
});
afterEach(() => portal.restore());

async function ask(args: Record<string, unknown>): Promise<SearchResponse> {
  const parsed = socrataToolZodSchema.parse({ type: 'query', domain: 'portal.example.test', dataset_id: 'abcd-1234', ...args });
  return (await handleSocrataTool(parsed)) as SearchResponse;
}

describe('a dataset with a column named count', () => {
  it.each(['count', 'count_1', 'count_2'])('the total is read when the portal names it %s', async (name) => {
    counted = [{ [name]: '18' }];
    const reply = await ask({ select: 'mode, count', limit: 2 });
    expect(reply).toMatchObject({ returned_rows: 2, total_rows: 18, data: rows });
  });

  it('"all" and a filter on the column: the total is read, and the filter is sent', async () => {
    counted = [{ count_1: '2' }];
    const reply = await ask({ where: 'count > 1000000', limit: 'all' });
    expect(reply).toMatchObject({ returned_rows: 2, total_rows: 2, has_more: false });
    expect(portal.bodies[0].query).toBe('SELECT count(*) WHERE count > 1000000 LIMIT 1');
  });

  it('a phrase that matches nothing still says so, beside an aggregate too', async () => {
    counted = [{ count_1: '0' }];
    rows = [];
    expect((await ask({ q: 'zzqq' })).search_note).toContain('matched no rows');
    rows = [{ count_1: '0' }];
    portal.restore();
    portal = installStubPortal(() => [{ count_1: '0' }]);
    expect((await ask({ q: 'zzqq', select: 'count(*)' })).search_note).toContain('matched no rows');
  });
});

describe('an answer that holds no count is still refused (#126)', () => {
  it.each([
    ['no row', []],
    ['another column', [{ mode: 'Bus' }]],
    ['a name that only starts like it', [{ count_total: '7', counted: '7' }]],
    ['a count that is not a whole number', [{ count_1: 'many' }]]
  ])('%s', async (_label, answer) => {
    counted = answer;
    await expect(ask({ limit: 2 })).rejects.toThrow('holds no count');
  });
});
