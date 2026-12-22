/**
 * A query with an explicit select returns the columns it selects (#112).
 *
 * MEASURED 2026-12-21 against a public portal: a select of four columns returned those four and
 * the portal's system fields (`:id`, `:version`, `:created_at`, `:updated_at`, and
 * `:@computed_region_*` on the rows that have them), for the parameter form and for full SoQL.
 * The rows here are those recordings (recorded-portal-rows.json says how they were made).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleSocrataTool } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { retrieveDocuments } from '../tools/document-retrieval.js';
import { documentCache } from '../utils/cache.js';
import { installStubPortal, isRowCount } from './stub-portal.js';

type Row = Record<string, unknown>;
type Recording = { arguments: Record<string, unknown>; rows: Row[] };
const recorded: Record<'fourColumns' | 'systemFieldNamed' | 'aliases' | 'selectStar' | 'grouped', Recording> = JSON.parse(
  readFileSync(new URL('./recorded-portal-rows.json', import.meta.url), 'utf8')
);

let portal: ReturnType<typeof installStubPortal>;
let rows: Row[];
let total: number;

beforeEach(() => {
  rows = [];
  total = 100;
  portal = installStubPortal((body) => (isRowCount(body) ? [{ count: String(total) }] : rows));
});
afterEach(() => portal.restore());

async function ask(args: Record<string, unknown>, portalRows: Row[]): Promise<Row[]> {
  rows = portalRows;
  const reply = (await handleSocrataTool({ type: 'query', domain: 'portal.example.test', ...args })) as SearchResponse;
  return reply.data as Row[];
}

const FOUR = ['unique_key', 'agency', 'borough', 'complaint_type'];
const four = (row: Row) => Object.fromEntries(FOUR.map((name) => [name, row[name]]));

describe('recorded responses', () => {
  const { fourColumns, systemFieldNamed, aliases, selectStar, grouped } = recorded;

  it('the recordings carry system fields, so the cases below are in play', () => {
    for (const { rows: [row] } of [fourColumns, systemFieldNamed, aliases, selectStar]) {
      expect(Object.keys(row)).toEqual(expect.arrayContaining([':version', ':created_at']));
    }
  });

  it('four selected columns give exactly four keys: the select parameter', async () => {
    const data = await ask(fourColumns.arguments, fourColumns.rows);
    expect(data.map((row) => Object.keys(row))).toEqual([FOUR, FOUR, FOUR]);
    expect(data).toEqual(fourColumns.rows.map(four));
  });

  it('four selected columns give exactly four keys: full SoQL', async () => {
    const { select, ...rest } = fourColumns.arguments;
    const data = await ask({ ...rest, query: `SELECT ${select} WHERE agency != 'X' ORDER BY unique_key LIMIT 3` }, fourColumns.rows);
    expect(data).toEqual(fourColumns.rows.map(four));
  });

  it('every way the parameters fetch rows: a limit, "all", and a preview of a large dataset', async () => {
    for (const [limit, count] of [[3, 3], ['all', 3], [3, 60_000]] as const) {
      total = count;
      expect(await ask({ ...fourColumns.arguments, limit }, fourColumns.rows)).toEqual(fourColumns.rows.map(four));
    }
  });

  it('a named :id stays, and the other system fields go', async () => {
    const [row] = systemFieldNamed.rows;
    expect(await ask(systemFieldNamed.arguments, [row])).toEqual([{ ':id': row[':id'], borough: row.borough }]);
  });

  it('an alias returns the alias, not the field it was made from', async () => {
    const [row] = aliases.rows;
    expect(await ask(aliases.arguments, [row])).toEqual([{ b: row.b, seen: row.seen }]);
  });

  it('SELECT *, a select of *, and no select are unchanged', async () => {
    const { query: _query, ...rest } = selectStar.arguments;
    expect(await ask(selectStar.arguments, selectStar.rows)).toEqual(selectStar.rows);
    expect(await ask({ ...rest, select: '*' }, selectStar.rows)).toEqual(selectStar.rows);
    expect(await ask(rest, selectStar.rows)).toEqual(selectStar.rows);
  });

  it('a grouped answer, which carries no system fields, is unchanged', async () => {
    expect(await ask(grouped.arguments, grouped.rows)).toEqual(grouped.rows);
  });
});

/** The system fields left on a row for a statement, from a row that carries all of these. */
const SYSTEM = [':id', ':version', ':created_at', ':updated_at', ':@computed_region_f5dn_yrer'];
const FULL_ROW: Row = { boro: 'Queens', ...Object.fromEntries(SYSTEM.map((name) => [name, 'x'])) };
async function systemFieldsLeft(statement: string): Promise<string[]> {
  const [row] = await ask({ dataset_id: 'abcd-1234', query: statement }, [FULL_ROW]);
  return Object.keys(row).filter((name) => name.startsWith(':'));
}

describe('which system fields a select names', () => {
  it.each<[string, string[]]>([
    ['SELECT boro', []],
    ['select boro from @this where :id is not null order by :created_at limit 1', []],
    ['SELECT DISTINCT boro', []],
    ['SELECT DISTINCT :id, boro', [':id']],
    ['SELECT boro,:id,:@computed_region_f5dn_yrer', [':id', ':@computed_region_f5dn_yrer']],
    ['SELECT :ID, `:version`, boro', [':id', ':version']],
    ['SELECT boro\n  , :id\nWHERE boro IS NOT NULL', [':id']],
    // Commas and keywords inside parentheses, string literals and backticks.
    ["SELECT concat(boro, ', from :id, ') AS label, case(boro = 'a', :version, true, 'b') AS c", []],
    ["SELECT 'it''s, :id, from' AS note, :version", [':version']],
    ['SELECT `from, :id,` AS a, :version', [':version']],
    ['SELECT date_trunc_ym(:created_at) AS month', []],
    ['SELECT date_extract_y(:created_at), boro', []],
    ['SELECT latitude * longitude AS product', []],
    ['SELECT boro::text AS b', []],
    ['SELECT :created_at::text AS created', []],
    // A column whose name starts with a keyword.
    ['SELECT from_date, order_number, :id', [':id']],
    // The last stage of a pipe.
    ['SELECT :id, boro |> SELECT boro', []],
    ['SELECT * |> SELECT boro, :id', [':id']],
    ["SELECT '|> SELECT *' AS a, boro", []]
  ])('%s', async (statement, left) => {
    expect(await systemFieldsLeft(statement)).toEqual(left);
  });

  it.each([
    'SELECT *',
    'SELECT :*, boro',
    'SELECT *, :id',
    'SELECT upper(boro) AS b, *',
    'SELECT * (EXCEPT boro), upper(boro) AS b',
    'SELECT @a.*, boro FROM @this AS t JOIN @abcd-1235 AS a ON a.boro = boro',
    'SELECT boro |> SELECT *'
  ])('a wildcard keeps every field: %s', async (statement) => {
    expect(await systemFieldsLeft(statement)).toEqual(SYSTEM);
  });

  it.each([
    ['a set operator', 'SELECT boro UNION SELECT boro'],
    ['a comment', 'SELECT boro -- , :id'],
    ['a block comment', "SELECT boro /* it's */"],
    ['a quote left open', "SELECT boro, 'a"],
    ['a parenthesis left open', 'SELECT upper(boro'],
    ['a backslash in a double-quoted string', 'SELECT "a\\", :id" AS a, boro'],
    ['an empty item', 'SELECT boro, , :id'],
    ['DISTINCT ON', 'SELECT DISTINCT ON (boro) :id'],
    ['a hint', 'SELECT hint(materialized) *'],
    ['a keyword used as a column name', 'SELECT boro, search, :id'],
    ['a keyword used as an alias', 'SELECT upper(boro) AS limit, :id'],
    ['a system field reached through a join', 'SELECT @a.:id, boro'],
    ['an unnamed expression on a system field', 'SELECT :created_at::text, boro'],
    ['an unnamed system field in parentheses', 'SELECT (:id), boro']
  ])('a select that cannot be read with confidence leaves the rows as they are: %s', async (_label, statement) => {
    expect(await systemFieldsLeft(statement)).toEqual(SYSTEM);
  });

  it('the select parameter is read the same way', async () => {
    const left = async (select: string) => Object.keys((await ask({ dataset_id: 'abcd-1234', select }, [FULL_ROW]))[0]);
    expect(await left('DISTINCT :id, boro')).toEqual(['boro', ':id']);
    expect(await left("concat(boro, ',') AS b, boro")).toEqual(['boro']);
    expect(await left('boro, *')).toEqual(Object.keys(FULL_ROW));
  });
});

describe('fetch finds a record by :id, which it learns from a SELECT * row', () => {
  it('on a dataset with an id column of its own', async () => {
    documentCache.clear();
    rows = [{ id: '7', ...FULL_ROW }];
    const documents = await retrieveDocuments({ ids: ['row-aaaa'], datasetId: 'abcd-1234', domain: 'portal.example.test' });
    expect(portal.bodies.map((body) => body.query)).toEqual(['SELECT * LIMIT 1', "SELECT * WHERE :id = 'row-aaaa' LIMIT 50000"]);
    expect(documents).toEqual(rows);
  });
});
