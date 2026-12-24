/**
 * LIMIT or OFFSET written inside a clause parameter, and a count that answers no count (#126).
 *
 * The server counts the rows that match by putting the caller's `where` into a statement of its
 * own, so page text there applied to the one row the count returns, and the missing row was read as
 * a total of 0. The stub portal holds 100 rows and applies a statement's page as a portal does.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { handleSocrataTool, socrataToolZodSchema } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { ErrorCode } from '../utils/mcp-errors.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';
import { rowsYielded } from './portal-rows.js';
import { installStubPortal, type DataQueryBody } from './stub-portal.js';

const HELD = 100;
const COUNT = /^SELECT count\(\*\)(?!,)/;

let portal: ReturnType<typeof installStubPortal>;
/** What the portal answers the server's own count with, in place of the count. */
let counted: unknown[] | undefined;

function answer({ query }: DataQueryBody): unknown[] {
  if (COUNT.test(query)) return counted ?? Array.from({ length: rowsYielded(query, 1) }, () => ({ count: String(HELD) }));
  return Array.from({ length: rowsYielded(query, HELD) }, (_, i) => ({ n: String(i) }));
}

beforeEach(() => {
  counted = undefined;
  portal = installStubPortal(answer);
});
afterEach(() => portal.restore());

async function ask(args: Record<string, unknown>): Promise<SearchResponse> {
  const parsed = socrataToolZodSchema.parse({ type: 'query', domain: 'portal.example.test', dataset_id: 'abcd-1234', ...args });
  return (await handleSocrataTool(parsed)) as SearchResponse;
}
/** The error the call ends with, or the reply it should not have given. */
async function refusal(args: Record<string, unknown>): Promise<{ code?: number; message: string }> {
  return ask(args).then(
    (reply) => ({ message: `replied ${JSON.stringify({ ...reply, data: undefined })}` }),
    (error: { code?: number; message: string }) => error
  );
}
const sent = () => portal.bodies.map((body) => body.query);

describe('page text inside a clause is refused before any request is sent', () => {
  it.each([
    ['where', 'OFFSET', { where: 'a = 1 OFFSET 5', limit: 'all' }],
    ['where', 'OFFSET', { where: 'a = 1 OFFSET 5' }],
    ['where', 'LIMIT', { where: 'a = 1 LIMIT 5', limit: 'all' }],
    ['select', 'LIMIT', { select: 'boro LIMIT 5' }],
    ['select', 'OFFSET', { select: 'boro OFFSET 5' }],
    ['group', 'LIMIT', { select: 'boro', group: 'boro LIMIT 5' }],
    ['group', 'OFFSET', { select: 'boro', group: 'boro OFFSET 5' }],
    ['having', 'LIMIT', { select: 'boro', group: 'boro', having: 'count(*) > 1 LIMIT 5' }],
    ['having', 'OFFSET', { select: 'boro', group: 'boro', having: 'count(*) > 1 OFFSET 5' }],
    ['order', 'LIMIT', { order: 'boro DESC LIMIT 5' }],
    ['order', 'OFFSET', { order: 'boro DESC OFFSET 5' }],
    ['where', 'OFFSET', { where: 'a = 1 offset\n 5' }],
    ['where', 'OFFSET', { where: 'a = 1 OFFSET /* five */ 5' }],
    ['where', 'OFFSET', { where: 'a = 1OFFSET 5' }],
    ['where', 'OFFSET', { where: 'a = 1 OFFSET 0' }],
    ['where', 'LIMIT', { where: "note = 'it''s (5' LIMIT 5" }],
    ['where', 'LIMIT', { where: 'id IN (SELECT id LIMIT 3) LIMIT 5' }],
    ['where', 'OFFSET', { where: 'a = 1 |> SELECT * OFFSET 5', limit: 'all' }],
    ['order', 'LIMIT', { order: 'boro LIMIT 5 |> SELECT *' }]
  ])('%s with %s: %j', async (clause, word, args) => {
    const { code, message } = await refusal(args);
    expect(message).toMatch(new RegExp(`^${clause} holds ${word === 'LIMIT' ? 'a LIMIT' : 'an OFFSET'}\\b`));
    expect(message).toMatch(/\blimit and offset parameters\b.*\bfull statement in query\b/);
    expect(code).toBe(ErrorCode.InvalidParams);
    expect(misclassifyingWordsIn(message)).toEqual([]);
    expect(sent()).toEqual([]);
  });
});

describe('a clause that only looks like it holds page text is sent as it is', () => {
  beforeEach(() => {
    // The stub's page reader takes a column named limit for a LIMIT, so these are answered unread.
    portal.restore();
    portal = installStubPortal(({ query }) => (COUNT.test(query) ? [{ count: String(HELD) }] : Array.from({ length: 5 }, () => ({ n: '0' }))));
  });

  it.each([
    ['a column named limit', { where: 'limit > 5' }],
    ['a column named offset', { where: '5 < offset AND offset < 9' }],
    ['both, selected', { select: 'limit, offset, 5 AS five' }],
    ['both, ordered by', { order: 'limit, offset DESC' }],
    ['both, grouped by', { select: 'limit, offset', group: 'limit, offset', having: 'limit = 5' }],
    ['a name that ends in one', { where: 'speed_limit = 5 OR day_offset = 5' }],
    ['a quoted value', { where: "note = 'LIMIT 5 OFFSET 5'" }],
    ['a quoted value with a quote in it', { where: "note = 'it''s LIMIT 5'" }],
    ['a double-quoted value', { where: 'note = "LIMIT 5"' }],
    ['a name in backticks', { select: 'boro AS `LIMIT 5`' }],
    ['a line comment', { where: 'a = 1 -- LIMIT 5\n AND b = 2' }],
    ['a block comment', { where: 'a = 1 /* OFFSET 5 */ AND b = 2' }],
    ['a LIMIT of a subquery', { where: 'id IN (SELECT id LIMIT 5)' }],
    ['an OFFSET of a subquery', { where: 'id IN (SELECT id ORDER BY id LIMIT 5 OFFSET 5)' }]
  ])('%s', async (_label, args: Record<string, string>) => {
    const reply = await ask({ ...args, limit: 5 });
    expect(reply.returned_rows).toBe(5);
    for (const text of Object.values(args)) expect(sent().at(-1)).toContain(text);
  });

  it('beside a full statement no clause is applied, so none is refused', async () => {
    const reply = await ask({ query: 'SELECT boro LIMIT 3', where: 'a = 1 LIMIT 5' });
    expect(reply.returned_rows).toBe(3);
    expect(reply.search_note).toContain('where');
    expect(sent()).toEqual(['SELECT boro LIMIT 4']);
  });
});

describe('a count that answers no count is not a count of 0', () => {
  /** Text the reader lets through and the portal may answer with no row. */
  const where = 'a = 1 |> SELECT * WHERE false';

  it.each([
    ['no row', []],
    ['a row with no count', [{ n: '1' }]],
    ['a count of null', [{ count: null }]],
    ['an empty count', [{ count: '' }]],
    ['a count that is not a number', [{ count: 'many' }]]
  ])('%s: the call ends with an error, and no rows are asked for', async (_label, rows) => {
    counted = rows;
    for (const limit of ['all', 5, undefined]) {
      portal.bodies.length = 0;
      const { code, message } = await refusal({ where, limit });
      expect(message).toMatch(/^The total could not be read\b/);
      expect(code).toBe(ErrorCode.InvalidParams);
      expect(misclassifyingWordsIn(message)).toEqual([]);
      expect(sent()).toHaveLength(1);
    }
  });

  it('beside a search phrase and groups, no phrase is said to have matched nothing', async () => {
    portal.restore();
    portal = installStubPortal(() => []);
    const { message } = await refusal({ select: 'boro, count(*)', group: 'boro', q: 'parks' });
    expect(message).toMatch(/^The total could not be read\b/);
  });

  it.each([['0'], [0]])('a count of %j is a total of 0', async (count) => {
    counted = [{ count }];
    expect(await ask({ where: 'a = 1', limit: 'all' })).toMatchObject({ returned_rows: 0, total_rows: 0, has_more: false });
  });
});
