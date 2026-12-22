/**
 * The server's row limit applies to every statement it sends (#121).
 *
 * The stub portal holds `held` rows and yields what a portal yields for the statement it was sent
 * (`rowsYielded`), so each case checks how many rows were asked for, as well as the text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { appendLimit } from '../utils/soql-limit.js';
import { rowsYielded } from './portal-rows.js';
import { installStubPortal, isRowCount, type DataQueryBody } from './stub-portal.js';

const CAP = 5;

let portal: ReturnType<typeof installStubPortal>;
let yielded: number[];
let held: number;

function answer(body: DataQueryBody): unknown[] {
  if (isRowCount(body)) return [{ count: String(held) }];
  yielded.push(rowsYielded(body.query, held));
  return Array.from({ length: yielded.at(-1)! }, (_, i) => ({ n: String(i) }));
}

beforeEach(() => {
  vi.stubEnv('MAX_RAW_ROWS', String(CAP));
  yielded = [];
  held = 100;
  portal = installStubPortal(answer);
});
afterEach(() => {
  portal.restore();
  vi.unstubAllEnvs();
});

async function ask(args: Record<string, unknown>): Promise<SearchResponse> {
  const parsed = socrataToolZodSchema.parse({ type: 'query', domain: 'portal.example.test', dataset_id: 'abcd-1234', ...args });
  return (await handleSocrataTool(parsed)) as SearchResponse;
}
const sent = () => portal.bodies.at(-1)!.query;

const ADDED = ` LIMIT ${CAP + 1}`;
const ADDED_TO_A_UNION = ` |> SELECT :*, *${ADDED}`;

describe('a statement with no LIMIT of its own', () => {
  it.each([
    ['a line comment', 'SELECT boro -- the borough'],
    ['an empty line comment', 'SELECT boro --'],
    ['a line comment that holds a LIMIT', 'SELECT boro -- LIMIT 3'],
    ['a line comment and a line break', 'SELECT boro -- the borough\n'],
    ['a line comment and a carriage return', 'SELECT boro -- the borough\r'],
    ['two line comments', 'SELECT boro -- one\n -- two'],
    ['a block comment', 'SELECT boro /* the borough */'],
    ['a block comment over lines', 'SELECT boro /* the\n borough */\n'],
    ['a block comment that holds a LIMIT', 'SELECT boro /* LIMIT 3 */'],
    ['a block comment, then a line comment', 'SELECT boro /* one */ -- two'],
    ['a line break', 'SELECT boro\nWHERE score > 1\n\n'],
    ['a comment before its last clause', "SELECT boro -- the borough\nWHERE boro = 'Queens'"],
    ['two hyphens in a quoted value', "SELECT boro WHERE note = 'a -- b'"],
    ['a block comment opened in a quoted value', "SELECT boro WHERE note = 'a /* b'"],
    ['a quote, two hyphens and a LIMIT in a quoted value', "SELECT boro WHERE note = 'it''s -- LIMIT 3'"],
    ['a backslash that ends a quoted value', "SELECT boro WHERE note != 'a\\' -- it's"],
    ['a double-quoted value', 'SELECT boro WHERE note = "a \\" -- LIMIT 3"'],
    ['a name in backticks', 'SELECT boro AS `a -- LIMIT 3`'],
    ['a LIMIT in a subquery', 'SELECT boro JOIN (SELECT id FROM @wxyz-5678 LIMIT 3) AS t ON t.id = id -- x'],
    ['a LIMIT in an earlier stage', 'SELECT boro LIMIT 50 |> SELECT boro -- x'],
    ['an OFFSET', 'SELECT boro OFFSET 2 -- x']
  ])('%s', async (_label, query) => {
    const reply = await ask({ query });
    expect(yielded, sent()).toEqual([CAP + 1]);
    expect(sent().replace(ADDED, '')).toBe(query.trim());
    expect(reply).toMatchObject({ returned_rows: CAP, has_more: true });
  });

  it('a trailing semicolon stays last, for the portal to answer', async () => {
    for (const [query, expected] of [
      ['SELECT boro;', `SELECT boro${ADDED};`],
      ['SELECT boro ; -- x', `SELECT boro${ADDED} ; -- x`]
    ]) {
      await expect(ask({ query })).rejects.toThrow('refuses ;');
      expect(sent()).toBe(expected);
    }
  });
});

describe('a statement with a LIMIT past the cap: only the number changes', () => {
  it.each([
    ['SELECT boro LIMIT 50 -- x', 'SELECT boro LIMIT 6 -- x'],
    ['SELECT boro /* LIMIT 3 */ LIMIT 50', 'SELECT boro /* LIMIT 3 */ LIMIT 6'],
    ['SELECT boro -- LIMIT 3\n limit\n 50 offset 2', 'SELECT boro -- LIMIT 3\n limit\n 6 offset 2'],
    ['SELECT boro LIMIT -- rows\n 50', 'SELECT boro LIMIT -- rows\n 6'],
    ["SELECT boro WHERE 'a'='a'LIMIT 50", "SELECT boro WHERE 'a'='a'LIMIT 6"],
    ['SELECT boro WHERE 1=1LIMIT 50', 'SELECT boro WHERE 1=1LIMIT 6'],
    ['SELECT boro WHERE note = "\\" LIMIT 3" LIMIT 50', 'SELECT boro WHERE note = "\\" LIMIT 3" LIMIT 6']
  ])('%s', async (query, expected) => {
    const reply = await ask({ query });
    expect(sent()).toBe(expected);
    expect(yielded).toEqual([CAP + 1]);
    expect(reply.limit_note).toContain('requested 50');
  });
});

describe('a union: the limit is on all of it, in a stage of its own', () => {
  it.each([
    'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678',
    'SELECT boro UNION SELECT boro FROM @wxyz-5678 -- x',
    'SELECT boro INTERSECT SELECT boro FROM @wxyz-5678',
    'SELECT boro MINUS SELECT boro FROM @wxyz-5678',
    'SELECT boro WHERE 1=1UNION ALL SELECT boro FROM @wxyz-5678',
    'SELECT boro UNION ALL (SELECT boro FROM @wxyz-5678)',
    'SELECT boro LIMIT 3 UNION ALL SELECT boro FROM @wxyz-5678',
    'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 LIMIT 3',
    'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 LIMIT 50',
    'SELECT boro GROUP BY boro UNION ALL SELECT boro FROM @wxyz-5678'
  ])('%s', async (query) => {
    const reply = await ask({ query });
    expect(yielded, sent()).toEqual([CAP + 1]);
    expect(sent().replace(ADDED_TO_A_UNION, '')).toBe(query);
    expect(reply).toMatchObject({ returned_rows: CAP, has_more: true });
    expect(reply.limit_note).toContain('safety default');
  });

  it('up to the cap: whole, unless a LIMIT on the last part may have left rows out', async () => {
    held = 2;
    expect(await ask({ query: 'SELECT boro LIMIT 1 UNION ALL SELECT boro FROM @wxyz-5678' })).toMatchObject({
      returned_rows: 3,
      has_more: false,
      total_rows: 3
    });
    for (const query of ['SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 LIMIT 1', 'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 LIMIT 1 -- x']) {
      const reply = await ask({ query });
      expect(reply.returned_rows).toBe(3);
      expect(reply).not.toHaveProperty('has_more');
      expect(reply).not.toHaveProperty('total_rows');
    }
  });

  it('a union in an earlier stage takes the limit of the last stage', async () => {
    await ask({ query: 'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 |> SELECT boro' });
    expect(sent()).toBe(`SELECT boro UNION ALL SELECT boro FROM @wxyz-5678 |> SELECT boro${ADDED}`);
  });
});

describe('a query made from parameters', () => {
  it.each([
    ['select', { select: 'boro -- x' }],
    ['where', { where: 'score > 1 -- x' }],
    ['where, a block comment', { where: 'score > 1 /* x */' }],
    ['order', { order: 'boro -- x' }],
    ['order, a union', { order: 'boro UNION ALL SELECT boro FROM @wxyz-5678' }],
    ['group', { select: 'boro, count(*)', group: 'boro -- x' }],
    ['having', { select: 'boro', group: 'boro', having: 'count(*) > 1 -- x' }]
  ])('%s: the rows asked for are the limit, or one more', async (_label, clauses) => {
    for (const limit of [2, 'all']) {
      yielded = [];
      const reply = await ask({ ...clauses, limit });
      const most = limit === 'all' ? CAP : 2;
      expect(reply.returned_rows, sent()).toBe(most);
      expect(yielded).toHaveLength(1);
      expect(yielded[0]).toBeLessThanOrEqual(most + 1);
    }
  });

  it('a clause that ends in a comment leaves the clauses after it in effect', async () => {
    await ask({ select: 'boro -- x', where: 'score > 1 -- y', group: 'boro -- z', order: 'boro', limit: 2 });
    expect(sent()).toBe('SELECT boro -- x\n WHERE score > 1 -- y\n GROUP BY boro -- z\n ORDER BY boro LIMIT 3 OFFSET 0');
    expect(portal.bodies).toHaveLength(1);
  });
});

it('a long text is read in well under a second', () => {
  for (const text of ['limit ', 'limit 1 ', ' ', ';', '\n', '(', "'", '"\\', '/*', '-- \n', 'union ', '|>', '9', '`']) {
    const started = performance.now();
    appendLimit('SELECT ' + text.repeat(50_000) + 'x', 'LIMIT 1');
    appendLimit('SELECT ' + text.repeat(50_000), 'LIMIT 1');
    expect(performance.now() - started, text).toBeLessThan(500);
  }
});
