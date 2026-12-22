/**
 * A search phrase reaches the portal, and the reply says what became of it (#88).
 *
 * MEASURED 2026-12-21 against a public portal. `q: "pizza"`, and `query: "pizza"` beside a dataset
 * id, returned unfiltered rows and the unfiltered count: neither was in any request. SoQL's
 * `SEARCH` filters rows and counts, to the same numbers as the older endpoint's `$q`. After `WHERE`
 * the portal refuses it when a `GROUP BY` follows; after `ORDER BY` and before `LIMIT` it was
 * accepted in every shape tried. A row matches when it holds every word of the phrase.
 *
 * What is checked is each request body as it reaches a stub portal.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { handleSocrataTool } from '../tools/socrata-tools.js';
import type { SearchResponse } from '../tools/search.js';
import { installStubPortal, isRowCount } from './stub-portal.js';
import { misclassifyingWordsIn } from './misclassifying-words.js';

const recorded = JSON.parse(readFileSync(new URL('./recorded-portal-rows.json', import.meta.url), 'utf8'));

const DOMAIN = 'portal.example.test';
const DATASET = '43nn-pn8j';

let portal: ReturnType<typeof installStubPortal>;
/** What the stub portal answers: the rows that match, by its count, and the rows it returns. */
let matching: number;
let rows: unknown[];

beforeEach(() => {
  matching = Number(recorded.filteredCount.rows[0].count);
  rows = recorded.distinct.rows;
  portal = installStubPortal((body) => (isRowCount(body) ? [{ count: String(matching) }] : rows));
});
afterEach(() => portal.restore());

async function ask(args: Record<string, unknown>): Promise<SearchResponse & { search_note?: string }> {
  return (await handleSocrataTool({ type: 'query', domain: DOMAIN, dataset_id: DATASET, ...args })) as SearchResponse;
}
const statements = () => portal.bodies.map((body) => body.query);

describe('the phrase is in the count request and the rows request', () => {
  it('q, after ORDER BY and before LIMIT', async () => {
    const reply = await ask({ select: 'boro', where: "boro = 'Queens'", order: 'boro', q: 'pizza', limit: 2 });
    expect(statements()).toEqual([
      "SELECT count(*) WHERE boro = 'Queens' SEARCH 'pizza' LIMIT 1",
      "SELECT boro WHERE boro = 'Queens' ORDER BY boro SEARCH 'pizza' LIMIT 2 OFFSET 0"
    ]);
    expect(reply.total_rows).toBe(4292);
  });

  it('q with a group: after HAVING and ORDER BY, where the portal accepts it', async () => {
    await ask({
      select: 'boro, count(*) AS n', where: "boro != '0'", group: 'boro', having: 'count(*) > 100', order: 'n DESC', q: 'pizza', limit: 6
    });
    expect(statements()[0]).toBe(
      "SELECT boro, count(*) AS n WHERE boro != '0' GROUP BY boro HAVING count(*) > 100 ORDER BY n DESC SEARCH 'pizza' LIMIT 7 OFFSET 0"
    );
  });

  it('a query that is a plain phrase', async () => {
    await ask({ query: 'pizza queens', limit: 2 });
    expect(statements()).toEqual([
      "SELECT count(*) SEARCH 'pizza queens' LIMIT 1",
      "SELECT * SEARCH 'pizza queens' LIMIT 2 OFFSET 0"
    ]);
  });

  it('"all", and a preview of a large dataset', async () => {
    await ask({ q: 'pizza', limit: 'all' });
    expect(statements()[1]).toBe("SELECT * SEARCH 'pizza' LIMIT 4292 OFFSET 0");
    portal.bodies.length = 0;
    matching = 60_000;
    await ask({ q: 'pizza', limit: 5 });
    expect(statements()[1]).toBe("SELECT * SEARCH 'pizza' LIMIT 5 OFFSET 0");
  });

  it('a single quote in the phrase is doubled; a backslash is sent as it is', async () => {
    await ask({ q: "joe's pizza\\", limit: 2 });
    expect(statements()).toEqual([
      "SELECT count(*) SEARCH 'joe''s pizza\\' LIMIT 1",
      "SELECT * SEARCH 'joe''s pizza\\' LIMIT 2 OFFSET 0"
    ]);
  });

  it('q beside a plain-phrase query: both are sent, and an identical phrase once', async () => {
    await ask({ query: 'pizza', q: 'queens', limit: 2 });
    expect(statements()[1]).toBe("SELECT * SEARCH 'pizza queens' LIMIT 2 OFFSET 0");
    portal.bodies.length = 0;
    await ask({ query: 'pizza', q: ' pizza ', limit: 2 });
    expect(statements()[1]).toBe("SELECT * SEARCH 'pizza' LIMIT 2 OFFSET 0");
  });
});

describe('a query that is the dataset id is not a phrase', () => {
  it.each([
    ['used as the dataset id', { dataset_id: undefined, query: DATASET }],
    ['equal to dataset_id', { query: DATASET }],
    ['equal to dataset_id but for case and space', { query: ` ${DATASET.toUpperCase()} ` }]
  ])('%s', async (_label, args) => {
    await ask({ ...args, limit: 2 });
    expect(statements()).toEqual(['SELECT count(*) LIMIT 1', 'SELECT * LIMIT 2 OFFSET 0']);
    portal.bodies.length = 0;
    await ask({ ...args, q: 'pizza', limit: 2 });
    expect(statements()).toEqual(["SELECT count(*) SEARCH 'pizza' LIMIT 1", "SELECT * SEARCH 'pizza' LIMIT 2 OFFSET 0"]);
  });
});

describe('the reply says what became of the phrase', () => {
  it('q beside a full SoQL query: not applied, and how to apply it', async () => {
    const reply = await ask({ query: 'SELECT boro LIMIT 2', q: 'pizza' });
    expect(statements()).toEqual(['SELECT boro LIMIT 3']);
    expect(reply.search_note).toContain('q was not applied');
    expect(reply.search_note).toContain('SEARCH');
    expect(reply.search_note).toContain('after ORDER BY and before LIMIT');
    expect(misclassifyingWordsIn(reply.search_note ?? ''), reply.search_note).toEqual([]);
  });

  it('a phrase that matches nothing: applied, every word must match, retry with fewer', async () => {
    matching = 0;
    rows = recorded.noMatch.rows;
    for (const args of [{ q: 'zzqqxx pizza' }, { query: 'zzqqxx pizza' }, { q: 'zzqqxx pizza', limit: 'all' }]) {
      const reply = await ask(args);
      expect(reply.returned_rows).toBe(0);
      expect(reply.search_note).toContain('The search phrase was applied and matched no rows');
      expect(reply.search_note).toContain('every word');
      expect(reply.search_note).toContain('fewer words');
      expect(reply.search_note).not.toContain('where');
      expect(misclassifyingWordsIn(reply.search_note ?? ''), reply.search_note).toEqual([]);
    }
  });

  it('with a where as well, the note names both and does not blame the phrase alone', async () => {
    matching = 0;
    rows = recorded.noMatch.rows;
    const { search_note: note } = await ask({ q: 'pizza', where: "boro = 'Atlantis'" });
    expect(note).toContain('The search phrase and the where filter were applied together, and no row matched both');
    expect(note).toContain('fewer words');
    expect(note).toContain('where');
    expect(misclassifyingWordsIn(note ?? ''), note).toEqual([]);
  });

  it('an aggregate over no matching rows says so too: the portal answers one row, a count of 0', async () => {
    matching = 0;
    rows = [{ n: '0' }];
    const reply = await ask({ select: 'count(*) AS n', q: 'zzqqxx' });
    expect(reply.data).toEqual([{ n: '0' }]);
    expect(reply.search_note).toContain('matched no rows');
  });

  it('is absent when the phrase matched, when an offset is past the end, and when no phrase was sent', async () => {
    expect(await ask({ q: 'pizza', limit: 2 })).not.toHaveProperty('search_note');
    expect(await ask({ query: 'SELECT boro LIMIT 2' })).not.toHaveProperty('search_note');

    rows = [];
    const past = await ask({ q: 'pizza', limit: 2, offset: 5000 });
    expect(past).toMatchObject({ returned_rows: 0, total_rows: 4292 });
    expect(past).not.toHaveProperty('search_note');
    // Groups that a having removed: the phrase matched rows.
    expect(await ask({ select: 'boro', group: 'boro', having: 'count(*) > 9999', q: 'pizza' })).not.toHaveProperty('search_note');

    matching = 0;
    expect(await ask({ where: "boro = 'Atlantis'" })).not.toHaveProperty('search_note');
    expect(await ask({ query: DATASET })).not.toHaveProperty('search_note');
    expect(await ask({ query: "SELECT boro SEARCH 'zzqqxx' LIMIT 2" })).not.toHaveProperty('search_note');
  });
});
