import { fetchFromSocrataApi } from '../utils/api.js';
import { hideNested, onlySelectedColumns } from '../utils/selected-columns.js';

// Constants for Socrata API limits
export const MAX_ROWS = 50000; // Socrata per-request hard limit
export const DEFAULT_PREVIEW_ROWS = 1000; // Default preview size for large datasets
// The most rows one query returns (#77): the cap on `limit`, on "all", and on a non-aggregating
// SoQL query. 10,000 is what the skill guidance tells a model never to exceed in one call. A
// larger `limit` is reduced to it, with a `limit_note`; "all" means every matching row from
// `offset` up to it, with `next_offset` when more remain. "all" used to page through up to
// 100,000 rows (ROW_FETCH_CAP, now retired) into one result. Read per call, not at import:
// src/index.ts loads .env (dotenv.config()) after every module has been imported, so a value read
// at import missed one set in .env.
export function maxRawRows(): number {
  return parseInt(process.env.MAX_RAW_ROWS || '10000', 10);
}

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

// Detect whether a SoQL query uses aggregation (GROUP BY or aggregate functions)
const AGGREGATION_PATTERN = /\b(GROUP\s+BY|COUNT\s*\(|SUM\s*\(|AVG\s*\(|MIN\s*\(|MAX\s*\()\b/i;
// The pattern above needs a letter or digit after the parenthesis, so it misses `count(*)` and
// `max(:updated_at)` (#116). These two read a statement with what is inside its quotes and
// parentheses hidden. A window function (`count(*) OVER (…)`) and a set operator return raw rows.
const AGGREGATE_CALL = /\b(COUNT|SUM|AVG|MIN|MAX)\s*\(/i;
const STILL_RETURNS_ROWS = /\b(OVER\s*\(|UNION\b|INTERSECT\b|MINUS\b)/i;

function isAggregationQuery(soql: string): boolean {
  if (AGGREGATION_PATTERN.test(soql)) return true;
  const shown = hideNested(soql);
  return shown !== undefined && AGGREGATE_CALL.test(shown) && !STILL_RETURNS_ROWS.test(shown);
}

// The LIMIT that bounds what a SoQL query returns: its last stage's, not one in an earlier stage
// (`… |> …`), a subquery or a literal.
function findSoqlLimit(soql: string): { rows: number; start: number; end: number } | undefined {
  const shown = hideNested(soql) ?? soql;
  const stage = shown.lastIndexOf('|>') + 1;
  const match = /\bLIMIT\s+(\d+)/i.exec(shown.slice(stage));
  if (!match) return undefined;
  const start = stage + match.index;
  return { rows: parseInt(match[1], 10), start, end: start + match[0].length };
}

// Bound a raw (non-aggregation) SoQL query by the cap (maxRawRows). The query sent asks for one row
// more than the cap, which is how the reply can tell a result the cap cut from one that just fits
// (#116). `clamped` is true if the LIMIT was reduced or added.
function clampRawQueryLimit(soql: string, cap: number): { query: string; clamped: boolean; originalLimit?: number } {
  if (isAggregationQuery(soql)) {
    return { query: soql, clamped: false };
  }

  const existing = findSoqlLimit(soql);

  if (existing === undefined) {
    // No LIMIT on a raw query — add safety default
    return { query: `${soql.trimEnd()} LIMIT ${cap + 1}`, clamped: true };
  }

  if (existing.rows > cap) {
    return {
      query: `${soql.slice(0, existing.start)}LIMIT ${cap + 1}${soql.slice(existing.end)}`,
      clamped: true,
      originalLimit: existing.rows
    };
  }

  return { query: soql, clamped: false };
}

// Response type with metadata
export interface SearchResponse {
  data: any[];
  is_sample: boolean;
  returned_rows: number;
  total_rows: number;
  has_more?: boolean;
  next_offset?: number;
  limit_note?: string;
  search_note?: string;
}

// What a reply says of a search phrase that was sent and matched nothing (#88), so that a caller
// can tell it from a dataset with no rows. `totalRows` counts the rows the phrase and `where`
// matched, so an offset past the last of them, or groups a `having` removed, is not this. An
// aggregate over no rows still answers one row, a count of 0.
function noMatchNote(params: { q?: string; where?: string }, totalRows: number, returnedRows: number): { search_note?: string } {
  if (!params.q || totalRows > 0 || returnedRows > 1) return {};
  return {
    search_note: params.where
      ? 'The search phrase and the where filter were applied together, and no row matched both. A row matches the phrase only when it contains every word of it. Retry with fewer words, or with a broader where.'
      : 'The search phrase was applied and matched no rows. A row matches only when it contains every word of the phrase. Retry with fewer words.'
  };
}

// What a reply says of the parameters a caller sent beside a full SoQL statement (#88, #116).
function notAppliedNote(names: string[]): { search_note?: string } {
  if (names.length === 0) return {};
  const one = names.length === 1;
  const listed = one ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
  const steps: string[] = [];
  if (names.includes('q')) {
    steps.push("To apply q, add SEARCH '<phrase>' to the statement, after ORDER BY and before LIMIT.");
  }
  if (names.some((name) => name !== 'q')) {
    steps.push(`To apply ${one ? 'it' : names.includes('q') ? 'the rest' : 'them'}, write ${one ? 'it' : 'each'} into the statement as its own clause.`);
  }
  return {
    search_note: `${listed} ${one ? 'was' : 'were'} not applied, because query is a full SoQL statement. ${steps.join(' ')} Or leave query out: without a statement, the parameters are applied.`
  };
}

// Helper function to get total row count for a dataset
export async function getRowCount(params: {
  datasetId: string;
  domain: string;
  where?: string;
  q?: string;
}): Promise<number> {
  const { datasetId, domain, where, q } = params;
  
  const apiParams: Record<string, unknown> = {
    $select: 'count(*)',
    $limit: 1
  };
  
  if (where) apiParams.$where = where;
  if (q) apiParams.$q = q;
  
  const baseUrl = `https://${domain}`;
  const response = await fetchFromSocrataApi<Array<{ count: string }>>(
    `/resource/${datasetId}.json`,
    apiParams,
    baseUrl
  );
  
  return parseInt(response[0]?.count || '0', 10);
}

// Enhanced search handler with pagination and metadata
export async function handleSearch(params: {
  datasetId: string;
  domain: string;
  soqlQuery?: string;
  limit?: number | 'all';
  offset?: number;
  select?: string;
  where?: string;
  order?: string;
  group?: string;
  having?: string;
  q?: string;
  /** Beside `soqlQuery`: the parameters the caller sent that the statement leaves unapplied. */
  notApplied?: string[];
}): Promise<SearchResponse> {
  const {
    datasetId,
    domain,
    soqlQuery,
    limit,
    offset = 0,
    select,
    where,
    order,
    group,
    having,
    q,
    notApplied = []
  } = params;
  const MAX_RAW_ROWS = maxRawRows();

  // If a full SoQL query is provided, we can't easily determine row count
  // So we'll fetch with the query and check results
  if (soqlQuery && soqlQuery.trim().length > 0) {
    // Bound raw (non-aggregation) queries by MAX_RAW_ROWS
    const { query: clampedQuery, clamped, originalLimit } = clampRawQueryLimit(soqlQuery, MAX_RAW_ROWS);

    const apiParams: Record<string, unknown> = {
      $query: clampedQuery
    };

    const baseUrl = `https://${domain}`;
    const answered = await fetchFromSocrataApi<Record<string, unknown>[]>(
      `/resource/${datasetId}.json`,
      apiParams,
      baseUrl
    );
    const cut = clamped && answered.length > MAX_RAW_ROWS;
    const data = cut ? answered.slice(0, MAX_RAW_ROWS) : answered;

    const result: SearchResponse = {
      data: onlySelectedColumns(data, soqlQuery),
      is_sample: false,
      returned_rows: data.length,
      total_rows: data.length, // Can't determine total with custom query
      has_more: data.length === MAX_ROWS, // Might have more if we hit the limit
      ...notAppliedNote(notApplied)
    };

    if (cut) {
      result.limit_note = originalLimit
        ? `Results limited to ${formatCount(MAX_RAW_ROWS)} rows (requested ${formatCount(originalLimit)}). Use aggregation (GROUP BY) to analyze the full dataset.`
        : `Results limited to ${formatCount(MAX_RAW_ROWS)} rows (safety default). Use aggregation (GROUP BY) to analyze the full dataset, or add an explicit LIMIT if you need fewer rows.`;
    }

    return result;
  }

  const asSelected = (rows: Record<string, unknown>[]) => (select ? onlySelectedColumns(rows, `SELECT ${select}`) : rows);

  // Get total row count first
  const totalRows = await getRowCount({ datasetId, domain, where, q });
  
  // Determine fetch strategy
  const requestAll = limit === 'all';
  // A limit above the cap is reduced to it, and the result says so when the cap left rows out.
  const userLimit = typeof limit === 'number' ? Math.min(limit, MAX_RAW_ROWS) : undefined;
  // `totalRows` counts rows before any grouping, so a query that groups many rows into a few is
  // told by the rows it returned (#116).
  const reduced = (returnedRows: number) =>
    typeof limit === 'number' && limit > MAX_RAW_ROWS && totalRows - offset > MAX_RAW_ROWS && returnedRows >= MAX_RAW_ROWS
      ? {
          limit_note: `Results limited to ${formatCount(MAX_RAW_ROWS)} rows per call (requested ${formatCount(limit)}). Use aggregation (GROUP BY) to analyze the full dataset, or page with offset.`
        }
      : {};

  // Case 1: Small dataset, or a specific limit, within the cap
  if (totalRows <= MAX_ROWS && !requestAll && (userLimit ?? totalRows) <= MAX_RAW_ROWS) {
    const apiParams: Record<string, unknown> = {
      $limit: userLimit ?? totalRows,
      $offset: offset
    };
    
    if (select) apiParams.$select = select;
    if (where) apiParams.$where = where;
    if (order) apiParams.$order = order;
    if (group) apiParams.$group = group;
    if (having) apiParams.$having = having;
    if (q) apiParams.$q = q;
    
    const baseUrl = `https://${domain}`;
    const data = await fetchFromSocrataApi<Record<string, unknown>[]>(
      `/resource/${datasetId}.json`,
      apiParams,
      baseUrl
    );
    
    return {
      data: asSelected(data),
      is_sample: false,
      returned_rows: data.length,
      total_rows: totalRows,
      ...reduced(data.length),
      ...noMatchNote(params, totalRows, data.length)
    };
  }

  // Case 2: User explicitly requested "all" data: every matching row from offset, up to the cap
  if (requestAll) {
    const allData: Record<string, unknown>[] = [];
    let currentOffset = offset;
    const maxToFetch = Math.min(Math.max(totalRows - offset, 0), MAX_RAW_ROWS);

    while (allData.length < maxToFetch) {
      const batchSize = Math.min(MAX_ROWS, maxToFetch - allData.length);
      const apiParams: Record<string, unknown> = {
        $limit: batchSize,
        $offset: currentOffset
      };
      
      if (select) apiParams.$select = select;
      if (where) apiParams.$where = where;
      if (order) apiParams.$order = order;
      if (group) apiParams.$group = group;
      if (having) apiParams.$having = having;
      if (q) apiParams.$q = q;
      
      const baseUrl = `https://${domain}`;
      const batch = await fetchFromSocrataApi<Record<string, unknown>[]>(
        `/resource/${datasetId}.json`,
        apiParams,
        baseUrl
      );
      
      if (batch.length === 0) break; // No more data
      
      allData.push(...batch);
      currentOffset += batch.length;
    }
    
    const hasMore = currentOffset < totalRows;

    return {
      data: asSelected(allData),
      is_sample: false,
      returned_rows: allData.length,
      total_rows: totalRows,
      has_more: hasMore,
      next_offset: hasMore ? currentOffset : undefined,
      ...(hasMore && allData.length >= MAX_RAW_ROWS
        ? {
            limit_note: `"all" returns at most ${formatCount(MAX_RAW_ROWS)} rows per call; ${formatCount(totalRows - currentOffset)} more match from next_offset. Continue from next_offset, or use aggregation (GROUP BY) to analyze the full dataset.`
          }
        : {}),
      ...noMatchNote(params, totalRows, allData.length)
    };
  }
  
  // Case 3: Large dataset, or no limit on more rows than the cap - return preview
  const previewLimit = userLimit ?? DEFAULT_PREVIEW_ROWS;
  const apiParams: Record<string, unknown> = {
    $limit: Math.min(previewLimit, MAX_ROWS),
    $offset: offset
  };
  
  if (select) apiParams.$select = select;
  if (where) apiParams.$where = where;
  if (order) apiParams.$order = order;
  if (group) apiParams.$group = group;
  if (having) apiParams.$having = having;
  if (q) apiParams.$q = q;
  
  const baseUrl = `https://${domain}`;
  const data = await fetchFromSocrataApi<Record<string, unknown>[]>(
    `/resource/${datasetId}.json`,
    apiParams,
    baseUrl
  );
  
  return {
    data: asSelected(data),
    is_sample: true,
    returned_rows: data.length,
    total_rows: totalRows,
    has_more: offset + data.length < totalRows,
    next_offset: offset + data.length < totalRows ? offset + data.length : undefined,
    ...reduced(data.length)
  };
}