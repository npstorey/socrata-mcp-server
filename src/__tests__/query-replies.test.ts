/**
 * What a `get_data` query replies about its limit, its phrase and the parameters it left out (#116).
 *
 * The stub portal holds `held` rows and applies the statement's last LIMIT, as a portal does; an
 * aggregate answers one row. Each case checks the statement sent as well as the reply.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import { isSoqlStatement } from '../utils/soql-statement.js';
import type { SearchResponse } from '../tools/search.js';
import { installStubPortal, isRowCount, type DataQueryBody } from './stub-portal.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const DOMAIN = 'portal.example.test';
const DATASET = 'abcd-1234';
const CAP = 5;

let portal: ReturnType<typeof installStubPortal>;
/** Rows that match, by the portal's count, and rows the statement yields before its LIMIT. */
let matching: number;
let held: number;

function answer(body: DataQueryBody): unknown[] {
  if (isRowCount(body) && body.query.endsWith(' LIMIT 1')) return [{ count: String(matching) }];
  const limit = Number([...body.query.matchAll(/\bLIMIT (\d+)/gi)].at(-1)?.[1] ?? Infinity);
  return Array.from({ length: Math.min(held, limit) }, (_, i) => ({ n: String(i) }));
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

/** As src/index.ts calls it: the arguments parsed by the tool's schema, then the handler. */
async function ask(args: Record<string, unknown>): Promise<SearchResponse> {
  portal.bodies.length = 0;
  const parsed = socrataToolZodSchema.parse({ type: 'query', domain: DOMAIN, dataset_id: DATASET, ...args });
  return (await handleSocrataTool(parsed)) as SearchResponse;
}
const statements = () => portal.bodies.map((body) => body.query);

describe('limit_note: only on a reply the cap cut', () => {
  it.each([
    'SELECT count(*)',
    'SELECT max(:updated_at)',
    'SELECT sum((a + b)) AS total',
    "SELECT count(*) WHERE boro = 'Queens'",
    'SELECT count(id)'
  ])('an aggregate that answers one row carries no note: %s', async (query) => {
    held = 1;
    const reply = await ask({ query });
    expect(statements()).toEqual([`${query} LIMIT ${CAP + 1}`]);
    expect(reply.returned_rows).toBe(1);
    expect(reply).not.toHaveProperty('limit_note');
  });

  it.each([
    ['a window function', 'SELECT boro, count(*) OVER () AS n'],
    ['an aggregate named in a literal', "SELECT boro WHERE note = 'count(*)'"],
    ['an aggregate in a subquery', 'SELECT boro WHERE id IN (SELECT max(:id) FROM @wxyz-5678)'],
    ['an aggregate in one part of a union', 'SELECT count(*) UNION SELECT n FROM @wxyz-5678', ' |> SELECT :*, *']
  ])('%s: the note says what a statement of raw rows can do', async (_label, query, stage = '') => {
    const reply = await ask({ query });
    expect(statements()).toEqual([`${query}${stage} LIMIT ${CAP + 1}`]);
    expect(reply.returned_rows).toBe(CAP);
    expect(reply.limit_note).toContain(`Results limited to ${CAP} rows (safety default)`);
  });

  // The total counts the rows an OFFSET skips; an empty page after one states none (#124).
  for (const [label, query, sent, says, totals] of [
    ['with no LIMIT', 'SELECT boro', `SELECT boro LIMIT ${CAP + 1}`, 'safety default', [0, CAP - 1, CAP]],
    ['with a LIMIT past the cap', 'SELECT boro LIMIT 50 OFFSET 2', `SELECT boro LIMIT ${CAP + 1} OFFSET 2`, 'requested 50', [undefined, CAP + 1, CAP + 2]]
  ] as const) {
    it(`a statement ${label}: no note up to the cap, a note past it`, async () => {
      for (const [i, rows] of [0, CAP - 1, CAP].entries()) {
        held = rows;
        const whole = await ask({ query });
        expect(statements()).toEqual([sent]);
        expect(whole.returned_rows).toBe(held);
        expect(whole.total_rows, `${held} rows`).toBe(totals[i]);
        expect(whole, `${held} rows`).not.toHaveProperty('limit_note');
      }
      held = CAP + 1;
      const cut = await ask({ query });
      expect(cut.data).toHaveLength(CAP);
      expect(cut).toMatchObject({ returned_rows: CAP, has_more: true });
      expect(cut.limit_note).toContain(`Results limited to ${CAP} rows`);
      expect(cut.limit_note).toContain(says);
      expect(misclassifyingWordsIn(cut.limit_note ?? ''), cut.limit_note).toEqual([]);
    });
  }

  it('the LIMIT that counts is the last stage\'s: an earlier one, or one in a subquery or a literal, is left alone', async () => {
    for (const query of [
      'SELECT boro LIMIT 50 |> SELECT boro',
      'SELECT boro WHERE id IN (SELECT id FROM @wxyz-5678 LIMIT 50)',
      "SELECT boro WHERE note = 'LIMIT 50'"
    ]) {
      const cut = await ask({ query });
      expect(statements()).toEqual([`${query} LIMIT ${CAP + 1}`]);
      expect(cut.returned_rows).toBe(CAP);
      expect(cut.limit_note).toContain('safety default');
    }
    held = 2;
    expect(await ask({ query: 'SELECT boro LIMIT 50 |> SELECT boro' })).not.toHaveProperty('limit_note');
  });

  it('a limit parameter past the cap, on a query that groups many rows into a few', async () => {
    held = 3;
    const few = await ask({ select: 'boro, count(*) AS n', group: 'boro', limit: 50 });
    expect(statements()).toEqual([`SELECT boro, count(*) AS n GROUP BY boro LIMIT ${CAP + 1} OFFSET 0`]);
    expect(few.returned_rows).toBe(3);
    expect(few).not.toHaveProperty('limit_note');

    held = 100;
    expect((await ask({ limit: 50 })).limit_note).toContain('requested 50');
  });
});

describe('a phrase that begins with "select" is searched for', () => {
  it.each([
    'select committee hearings',
    'selective enforcement',
    'selected',
    'Select Board meeting minutes',
    'select low-income housing',
    'select-committee hearings',
    "select men's shelters",
    'select schools in queens',
    'select committee order of business',
    'select case studies',
    'select top 10 permits',
    'select comité público'
  ])('%s', async (query) => {
    const reply = await ask({ query, limit: 2 });
    const searched = query.replaceAll("'", "''");
    expect(statements()).toEqual([`SELECT count(*) SEARCH '${searched}' LIMIT 1`, `SELECT * SEARCH '${searched}' LIMIT 2 OFFSET 0`]);
    expect(reply.returned_rows).toBe(2);
    expect(reply).not.toHaveProperty('search_note');
  });

  it('with no dataset_id, a phrase of several words is refused and nothing is sent', async () => {
    for (const query of ['select committee hearings', 'selective enforcement']) {
      await expect(ask({ query, dataset_id: undefined })).rejects.toThrow('Dataset ID');
      expect(portal.bodies).toEqual([]);
    }
  });
});

describe('a SoQL statement still runs as a statement', () => {
  /** A LIMIT is sent asking for one row more (#121). */
  const asSent = (query: string) => query.trim().replace(/LIMIT 2$/, 'LIMIT 3');

  it.each([
    'select boro',
    'SELECT *',
    'SELECT*',
    '  select\n  boro,\n  dba',
    'SELECT :id, boro',
    'SELECT `boro`',
    'SELECT(score)',
    'SELECT -score',
    "SELECT 'x' AS label",
    'SELECT score - 1',
    "SELECT boro || ' ' || dba AS place",
    'SELECT boro AS borough',
    'SELECT DISTINCT boro',
    'select distinct boro, dba',
    'SELECT NOT flagged',
    "SELECT CASE WHEN boro = 'Queens' THEN 'q' END AS k",
    'SELECT CASE WHEN flagged THEN boro END AS k',
    'SELECT upper(boro) AS b',
    'SELECT boro FROM @wxyz-5678',
    "SELECT boro WHERE boro = 'Queens'",
    'SELECT boro GROUP BY boro',
    'SELECT boro HAVING count(*) > 1',
    'SELECT boro ORDER BY boro',
    "SELECT boro SEARCH 'pizza'",
    'SELECT boro LIMIT 2',
    'SELECT boro OFFSET 2',
    'SELECT boro |> SELECT boro',
    'SELECT boro JOIN @wxyz-5678 AS o ON o.id = id',
    'SELECT boro LEFT OUTER JOIN @wxyz-5678 AS o ON o.id = id',
    'SELECT boro UNION ALL SELECT boro FROM @wxyz-5678',
    'SELECT open AND late',
    'SELECT open or late',
    'SELECT closed IS NOT NULL',
    'SELECT closed is null',
    "SELECT boro LIKE 'Q%'",
    "SELECT boro NOT IN ('Queens')",
    'SELECT score BETWEEN 1 AND 5',
    'SELECT -- the borough name\n boro',
    'SELECT boro /* the name */ AS b',
    'SELECT concat(boro, dba, other)'
  ])('%s', async (query) => {
    await ask({ query });
    expect(statements()).toHaveLength(1);
    expect(statements()[0].startsWith(asSent(query))).toBe(true);
    // The same test decides whether a query names the dataset.
    await expect(ask({ query, dataset_id: undefined })).rejects.toThrow('Dataset ID');
  });

  it('a long text is read in well under a second', async () => {
    for (const query of ['select a b ' + 'case when '.repeat(20_000), 'select ' + "a-'".repeat(20_000), 'select' + ' '.repeat(50_000)]) {
      const started = performance.now();
      isSoqlStatement(query);
      expect(performance.now() - started).toBeLessThan(500);
    }
  });

  it('a statement with a mistake in it is still sent, so the portal can say what is wrong', async () => {
    for (const query of [
      "SELECT cuisine description WHERE boro = 'Queens'",
      'SELECT cuisine description, count(*) GROUP BY cuisine',
      'SELECT cuisine description LIMIT 2',
      'SELECT cuisine description FROM @abcd-1234',
      'SELECT DISTINCT cuisine description'
    ]) {
      await ask({ query });
      expect(statements(), query).toHaveLength(1);
      expect(statements()[0].startsWith(asSent(query))).toBe(true);
    }
  });
});

describe('beside a full SoQL statement, the reply names what was not applied', () => {
  const STATEMENT = 'SELECT boro LIMIT 2';
  const SENT = 'SELECT boro LIMIT 3';
  const all = { select: 'dba', where: 'score > 1', group: 'dba', having: 'count(*) > 1', order: 'dba', limit: 3, offset: 4 };

  it.each(Object.entries(all))('%s alone', async (name, value) => {
    const { search_note: note } = await ask({ query: STATEMENT, [name]: value });
    expect(statements()).toEqual([SENT]);
    expect(note).toMatch(new RegExp(`^${name} was not applied, because query is a full SoQL statement\\.`));
    expect(misclassifyingWordsIn(note ?? ''), note).toEqual([]);
  });

  it('every one sent, and only those', async () => {
    const { search_note: note } = await ask({ query: STATEMENT, ...all });
    expect(statements()).toEqual([SENT]);
    expect(note).toMatch(/^select, where, group, having, order, limit and offset were not applied,/);
    expect(misclassifyingWordsIn(note ?? ''), note).toEqual([]);

    const two = await ask({ query: STATEMENT, where: 'score > 1', limit: 'all' });
    expect(two.search_note).toMatch(/^where and limit were not applied,/);
  });

  it('q beside others: all are named, and how to apply q is still said', async () => {
    const { search_note: note } = await ask({ query: STATEMENT, q: 'pizza', where: 'score > 1', offset: 0 });
    expect(statements()).toEqual([SENT]);
    expect(note).toMatch(/^q, where and offset were not applied,/);
    expect(note).toContain("add SEARCH '<phrase>' to the statement, after ORDER BY and before LIMIT");
    expect(misclassifyingWordsIn(note ?? ''), note).toEqual([]);
  });

  it('a default the caller did not send, or a blank one, is not named', async () => {
    expect(await ask({ query: STATEMENT })).not.toHaveProperty('search_note');
    expect(await ask({ query: STATEMENT, where: '', q: ' ', limit: '' })).not.toHaveProperty('search_note');
    const { search_note: note } = await ask({ query: STATEMENT, order: 'dba' });
    expect(note).not.toMatch(/\b(limit|offset)\b/);
  });

  it('without a full SoQL statement they are applied, and nothing is said of them', async () => {
    const reply = await ask({ query: 'select committee hearings', ...all });
    expect(statements()).toEqual([
      "SELECT dba WHERE score > 1 GROUP BY dba HAVING count(*) > 1 ORDER BY dba SEARCH 'select committee hearings' LIMIT 4 OFFSET 4"
    ]);
    expect(reply).not.toHaveProperty('search_note');
  });
});
