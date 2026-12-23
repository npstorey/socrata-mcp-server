/**
 * What a `get_data` query replies of its own completeness (#119): `has_more`, `next_offset`,
 * `total_rows` and `is_sample` are true of what was asked, or left out.
 *
 * The stub portal counts `matching` rows, and yields `held` rows before a statement's last LIMIT
 * and OFFSET, which it applies as a portal does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { groupsItsRows } from '../utils/soql-shape.js';
import { rowsYielded } from './portal-rows.js';
import { installStubPortal, isRowCount, type DataQueryBody } from './stub-portal.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const DOMAIN = 'portal.example.test';
const DATASET = 'abcd-1234';
const CAP = 5;

let portal: ReturnType<typeof installStubPortal>;
let matching: number;
let held: number;

function answer(body: DataQueryBody): unknown[] {
  if (isRowCount(body) && body.query.endsWith(' LIMIT 1')) return [{ count: String(matching) }];
  const last = (clause: string) => [...body.query.matchAll(new RegExp(`\\b${clause} (\\d+)`, 'gi'))].at(-1)?.[1];
  const offset = Number(last('OFFSET') ?? 0);
  const end = Math.min(held, offset + Number(last('LIMIT') ?? Infinity));
  return Array.from({ length: Math.max(end - offset, 0) }, (_, i) => ({ n: String(offset + i) }));
}

beforeEach(() => {
  vi.stubEnv('MAX_RAW_ROWS', String(CAP));
  matching = held = 100;
  portal = installStubPortal(answer);
});
afterEach(() => {
  portal.restore();
  vi.unstubAllEnvs();
});

async function ask(args: Record<string, unknown>): Promise<SearchResponse> {
  portal.bodies.length = 0;
  const parsed = socrataToolZodSchema.parse({ type: 'query', domain: DOMAIN, dataset_id: DATASET, ...args });
  return (await handleSocrataTool(parsed)) as SearchResponse;
}
const statements = () => portal.bodies.map((body) => body.query);

describe('a SoQL statement the cap cut', () => {
  it('has_more is true and no total is stated; up to the cap, has_more is false and the total is the rows', async () => {
    for (const query of ['SELECT boro', 'SELECT boro LIMIT 50']) {
      held = CAP + 1;
      const cut = await ask({ query });
      expect(cut).toMatchObject({ returned_rows: CAP, has_more: true });
      expect(cut).toHaveProperty('limit_note');
      expect(cut).not.toHaveProperty('total_rows');

      held = CAP;
      const whole = await ask({ query });
      expect(whole).toMatchObject({ returned_rows: CAP, has_more: false, total_rows: CAP });
      expect(whole).not.toHaveProperty('limit_note');
    }
  });
});

describe('a SoQL statement with a LIMIT of its own', () => {
  it.each([
    ['SELECT boro LIMIT 3', 'SELECT boro LIMIT 4'],
    ['SELECT boro ORDER BY boro LIMIT 3 OFFSET 2', 'SELECT boro ORDER BY boro LIMIT 4 OFFSET 2'],
    ['SELECT boro limit  3 -- three', 'SELECT boro limit  4 -- three'],
    ['SELECT DISTINCT boro LIMIT 3', 'SELECT DISTINCT boro LIMIT 4'],
    ['SELECT boro, count(*) GROUP BY boro ORDER BY count(*) DESC LIMIT 3', 'SELECT boro, count(*) GROUP BY boro ORDER BY count(*) DESC LIMIT 4'],
    ['SELECT boro LIMIT 50 |> SELECT boro LIMIT 3', 'SELECT boro LIMIT 50 |> SELECT boro LIMIT 4']
  ])('%s: filled, it says whether more remain and states no total', async (query, asked) => {
    const filled = await ask({ query });
    expect(statements()).toEqual([asked]);
    expect(filled).toMatchObject({ returned_rows: 3, has_more: true, is_sample: false });
    expect(filled.data).toHaveLength(3);
    for (const field of ['total_rows', 'next_offset', 'limit_note']) expect(filled).not.toHaveProperty(field);
  });

  it('the rows it returns are all there are: has_more is false and they are the total', async () => {
    for (held of [3, 2, 0]) {
      const reply = await ask({ query: 'SELECT boro LIMIT 3' });
      expect(reply).toMatchObject({ returned_rows: held, has_more: false, total_rows: held });
    }
  });

  it('a LIMIT equal to the cap carries no limit_note: the reply holds what was asked for', async () => {
    const reply = await ask({ query: `SELECT boro LIMIT ${CAP}` });
    expect(statements()).toEqual([`SELECT boro LIMIT ${CAP + 1}`]);
    expect(reply).toMatchObject({ returned_rows: CAP, has_more: true });
    expect(reply).not.toHaveProperty('limit_note');
  });

  it('LIMIT 0 returns no rows, and says whether there are any', async () => {
    expect(await ask({ query: 'SELECT boro LIMIT 0' })).toMatchObject({ data: [], returned_rows: 0, has_more: true });
    held = 0;
    expect(await ask({ query: 'SELECT boro LIMIT 0' })).toMatchObject({ returned_rows: 0, has_more: false, total_rows: 0 });
  });
});

describe('a SoQL statement with an OFFSET (#124)', () => {
  beforeEach(() => {
    portal.restore();
    portal = installStubPortal((body) => Array.from({ length: rowsYielded(body.query, held) }, () => ({ n: '0' })));
  });

  it.each([
    'SELECT boro OFFSET 98',
    'SELECT boro LIMIT 3 OFFSET 98',
    'SELECT boro OFFSET 98 LIMIT 3',
    'SELECT boro LIMIT 50 offset  98 -- the end',
    'SELECT boro OFFSET /* the end */ 98',
    'SELECT offset_days, boro OFFSET 98',
    'SELECT DISTINCT boro LIMIT 3 OFFSET 98',
    'SELECT boro, count(*) GROUP BY boro ORDER BY count(*) DESC LIMIT 3 OFFSET 98'
  ])('%s: the last page counts the rows before it', async (query) => {
    expect(await ask({ query })).toMatchObject({ returned_rows: 2, has_more: false, total_rows: 100 });
  });

  it('a last page that is full counts them too, and a page before it states no total', async () => {
    expect(await ask({ query: 'SELECT boro LIMIT 3 OFFSET 97' })).toMatchObject({ returned_rows: 3, has_more: false, total_rows: 100 });
    const before = await ask({ query: 'SELECT boro LIMIT 3 OFFSET 96' });
    expect(before).toMatchObject({ returned_rows: 3, has_more: true });
    expect(before).not.toHaveProperty('total_rows');
  });

  it.each(['SELECT boro OFFSET 100', 'SELECT boro LIMIT 3 OFFSET 200', 'SELECT boro LIMIT 0 OFFSET 100'])(
    '%s: an empty page may be past the end, so no total is stated',
    async (query) => {
      const reply = await ask({ query });
      expect(reply).toMatchObject({ returned_rows: 0, has_more: false });
      expect(reply).not.toHaveProperty('total_rows');
    }
  );

  it('OFFSET 0 is no offset: an empty page is an empty result', async () => {
    for (held of [2, 0]) {
      expect(await ask({ query: 'SELECT boro OFFSET 0' })).toMatchObject({ returned_rows: held, has_more: false, total_rows: held });
    }
  });

  it.each([
    ['a union', 100, 'SELECT boro OFFSET 98 UNION SELECT boro OFFSET 98'],
    ['the last part of a union', 1, 'SELECT boro UNION SELECT boro OFFSET 98'],
    ['a stage before the last', 100, 'SELECT boro OFFSET 98 |> SELECT boro'],
    ['the last of two stages', 100, 'SELECT boro |> SELECT boro OFFSET 98'],
    ['a subquery', 3, 'SELECT boro JOIN (SELECT id FROM @wxyz-5678 OFFSET 98) AS t ON t.id = id'],
    ['a subquery, beside its own', 100, 'SELECT boro JOIN (SELECT id FROM @wxyz-5678 OFFSET 3) AS t ON t.id = id OFFSET 98'],
    ['a quoted value', 3, "SELECT boro WHERE note = 'OFFSET 98'"],
    ['a quoted value, beside its own', 100, "SELECT boro WHERE note = 'OFFSET 3' OFFSET 98"],
    ['a comment', 3, 'SELECT boro -- OFFSET 98'],
    ['a comment, beside its own', 100, 'SELECT boro /* OFFSET 3 */ OFFSET 98'],
    ['a column of that name', 3, 'SELECT boro, `offset`']
  ])('OFFSET in %s: no total is stated', async (_label, rows, query) => {
    held = rows;
    const reply = await ask({ query });
    expect(reply).toMatchObject({ has_more: false });
    expect(reply.returned_rows).toBeGreaterThan(0);
    expect(reply).not.toHaveProperty('total_rows');
  });

  it.each([
    'SELECT boro UNION SELECT boro',
    'SELECT boro |> SELECT boro',
    'SELECT boro JOIN (SELECT id FROM @wxyz-5678) AS t ON t.id = id'
  ])('%s: with no OFFSET anywhere, the rows are still the total', async (query) => {
    held = 2;
    const reply = await ask({ query });
    expect(reply).toMatchObject({ has_more: false, total_rows: reply.returned_rows });
  });
});

it('beside no statement, an offset leaves the total what was counted (#124)', async () => {
  for (const offset of [98, 200]) {
    for (const limit of [3, 'all']) {
      expect(await ask({ limit, offset })).toMatchObject({ returned_rows: offset === 98 ? 2 : 0, total_rows: 100 });
    }
  }
});

describe('a query that groups its rows', () => {
  // 60,000 rows match, past the size at which an ungrouped reply is a preview.
  const GROUPED = [
    ['group', { select: 'boro, count(*)', group: 'boro' }],
    ['group with having', { select: 'boro', group: 'boro', having: 'count(*) > 1' }],
    ['DISTINCT', { select: 'DISTINCT boro' }],
    ['an aggregate with no group', { select: 'count(*), max(score)' }],
    ['an aggregate inside a call', { select: 'round(avg(score), 1) AS mean' }],
    ['a median', { select: 'median(score)' }]
  ] as const;

  for (const [label, clauses] of GROUPED) {
    for (matching of [30, 60_000]) {
      const rows = matching;
      it(`${label}, ${rows} rows matching: every group returned is a whole answer`, async () => {
        matching = rows;
        held = 3;
        for (const limit of [3, 10, 50, 'all']) {
          const reply = await ask({ ...clauses, limit });
          expect(reply, String(limit)).toMatchObject({ returned_rows: 3, has_more: false, is_sample: false });
          for (const field of ['total_rows', 'next_offset', 'limit_note']) {
            expect(reply, String(limit)).not.toHaveProperty(field);
          }
          expect(portal.bodies, 'one request').toHaveLength(1);
        }
      });

      it(`${label}, ${rows} rows matching: a page of the groups says more remain, and from where`, async () => {
        matching = rows;
        held = 4;
        const first = await ask({ ...clauses, limit: 2 });
        expect(first).toMatchObject({ returned_rows: 2, has_more: true, next_offset: 2, is_sample: true });
        expect(first.data).toHaveLength(2);
        expect(first).not.toHaveProperty('total_rows');
        expect(first).not.toHaveProperty('limit_note');

        const last = await ask({ ...clauses, limit: 2, offset: first.next_offset });
        expect(last.data).toEqual([{ n: '2' }, { n: '3' }]);
        expect(last).toMatchObject({ has_more: false, is_sample: false });
        expect(last).not.toHaveProperty('next_offset');
      });
    }
  }

  it('the statement asks for one row more than the reply returns, and nothing else is sent', async () => {
    held = 3;
    await ask({ select: 'boro, count(*) AS n', group: 'boro', limit: 2, offset: 1 });
    expect(statements()).toEqual(['SELECT boro, count(*) AS n GROUP BY boro LIMIT 3 OFFSET 1']);
  });

  it.each([[50, 'requested 50'], ['all', '"all"']])('limit %s past the cap: a note only when groups were left out', async (limit, says) => {
    const query = { select: 'boro, count(*)', group: 'boro', limit };
    held = CAP;
    expect(await ask(query)).not.toHaveProperty('limit_note');
    held = CAP + 1;
    const cut = await ask(query);
    expect(cut).toMatchObject({ returned_rows: CAP, has_more: true, next_offset: CAP });
    expect(cut.limit_note).toContain(says);
    expect(misclassifyingWordsIn(cut.limit_note ?? ''), cut.limit_note).toEqual([]);
  });

  it('a phrase that matched nothing is still told from groups a having removed', async () => {
    held = 0;
    matching = 0;
    expect((await ask({ select: 'boro', group: 'boro', q: 'pizza' })).search_note).toContain('matched no rows');
    matching = 40;
    expect(await ask({ select: 'boro', group: 'boro', having: 'count(*) > 99', q: 'pizza' })).not.toHaveProperty('search_note');
  });
});

describe('a query that returns the rows themselves keeps its count', () => {
  it.each([
    ['no select', {}],
    ['a window function', { select: 'boro, sum(score) OVER () AS s' }],
    ['a filtered window function', { select: "boro, count(*) FILTER (WHERE boro = 'Queens') OVER () AS s" }],
    ['an aggregate named in a literal', { where: "note = 'count(id) GROUP BY'" }],
    ['a column whose name holds an aggregate', { select: 'account, discount' }]
  ])('%s', async (_label, clauses) => {
    const reply = await ask({ ...clauses, limit: 2 });
    expect(statements()).toHaveLength(2);
    expect(reply).toMatchObject({ returned_rows: 2, total_rows: 100 });

    expect(await ask({ ...clauses, limit: 'all' })).toMatchObject({ total_rows: 100, has_more: true, next_offset: CAP });
  });
});

describe('a statement that returns raw rows is held to the cap', () => {
  it.each([
    'SELECT boro, sum(score) OVER ()',
    'SELECT boro, count(id) OVER (PARTITION BY boro) AS n',
    'SELECT boro, round(sum(score) OVER (), 0) AS s',
    "SELECT boro, max(score) FILTER (WHERE boro = 'Queens') OVER () AS n",
    'SELECT boro, sum (score) over (order by (score)), avg(score) OVER ()',
    "SELECT boro WHERE note = 'sum(score)'",
    'SELECT boro JOIN (SELECT id, max(score) AS top FROM @wxyz-5678 GROUP BY id) AS t ON t.id = id'
  ])('%s', async (query) => {
    const reply = await ask({ query });
    expect(statements()).toEqual([`${query} LIMIT ${CAP + 1}`]);
    expect(reply).toMatchObject({ returned_rows: CAP, has_more: true });
    expect(reply.limit_note).toContain(`Results limited to ${CAP} rows`);
  });

  it.each([
    'SELECT sum(score)',
    'SELECT boro, sum(score) GROUP BY boro',
    'SELECT boro, sum(count(*)) OVER () GROUP BY boro',
    'SELECT count(*) OVER () AS n, sum(score) AS s',
    'SELECT round(sum(score), 0)',
    "SELECT count(id) FILTER (WHERE boro = 'Queens')"
  ])('and so is one that groups them: %s', async (query) => {
    held = CAP;
    const whole = await ask({ query });
    expect(statements()).toEqual([`${query} LIMIT ${CAP + 1}`]);
    expect(whole).toMatchObject({ returned_rows: CAP, has_more: false, total_rows: CAP });
    expect(whole).not.toHaveProperty('limit_note');

    held = CAP + 1;
    const cut = await ask({ query });
    expect(cut).toMatchObject({ returned_rows: CAP, has_more: true });
    expect(cut).not.toHaveProperty('total_rows');
    expect(cut.limit_note).toContain(`Results limited to ${CAP} rows (safety default)`);
    expect(cut.limit_note, 'it groups its rows already').not.toContain('Use aggregation');
    expect(misclassifyingWordsIn(cut.limit_note ?? ''), cut.limit_note).toEqual([]);
  });

  it('a long text is read in well under a second', () => {
    for (const text of ['sum(', '(select ', "'", '"\\', '/*', 'count(*) over ', '`', '--']) {
      const started = performance.now();
      groupsItsRows('SELECT ' + text.repeat(50_000));
      expect(performance.now() - started, text).toBeLessThan(500);
    }
  });
});

describe('with no dataset_id, a query names the dataset only when it is a dataset id', () => {
  it.each(['pizza', '311', 'not-an-id', 'abcd-12345', 'data.example.test', 'https://portal.example.test/d/abcd-1234'])(
    '%s is refused, and nothing is sent',
    async (query) => {
      await expect(ask({ query, dataset_id: undefined })).rejects.toThrow('Dataset ID');
      expect(portal.bodies).toEqual([]);
    }
  );

  it.each([DATASET, 'ABCD-1234', ` ${DATASET} `])('a dataset id there still works: "%s"', async (query) => {
    const reply = await ask({ query, dataset_id: undefined, limit: 2 });
    expect(statements()).toEqual(['SELECT count(*) LIMIT 1', 'SELECT * LIMIT 2 OFFSET 0']);
    expect(reply.returned_rows).toBe(2);
  });

  it('one word beside a dataset_id is still a search phrase', async () => {
    await ask({ query: 'pizza', limit: 2 });
    expect(statements()[1]).toBe("SELECT * SEARCH 'pizza' LIMIT 2 OFFSET 0");
  });
});
