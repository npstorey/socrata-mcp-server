import { fetchFromSocrataApi } from '../utils/api.js';
import { hideNested, onlySelectedColumns } from '../utils/selected-columns.js';
import { groupsItsRows, returnsFewerThanMatch } from '../utils/soql-shape.js';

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
  if (groupsItsRows(soql)) {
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
  /** Every row the query has, across pages. Left out when this reply does not know it (#119). */
  total_rows?: number;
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

interface SearchParams {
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
}

/** The clauses a query was given, as the portal takes them. */
function clausesOf({ select, where, order, group, having, q }: SearchParams): Record<string, unknown> {
  const given = Object.entries({ $select: select, $where: where, $order: order, $group: group, $having: having, $q: q });
  return Object.fromEntries(given.filter(([, clause]) => clause));
}

/** The clauses that decide whether a query returns the rows that match, or fewer made from them. */
function asStatement({ select, where, group, having }: SearchParams): string {
  return [`SELECT ${select ?? '*'}`, where && `WHERE ${where}`, group && `GROUP BY ${group}`, having && `HAVING ${having}`]
    .filter(Boolean)
    .join(' ');
}

/**
 * A query that groups its rows, or takes the distinct ones (#119). `getRowCount` counts the rows
 * that match, not the rows this returns, so no total is stated. One row more than the reply
 * returns is asked for instead, which says whether more remain at no extra request.
 */
async function searchGroups(
  params: SearchParams,
  cap: number,
  asSelected: (rows: Record<string, unknown>[]) => Record<string, unknown>[]
): Promise<SearchResponse> {
  const { datasetId, domain, limit, offset = 0, where, q } = params;
  const most = typeof limit === 'number' ? Math.min(limit, cap) : cap;

  const apiParams = { $limit: most + 1, $offset: offset, ...clausesOf(params) };

  const answered = await fetchFromSocrataApi<Record<string, unknown>[]>(
    `/resource/${datasetId}.json`,
    apiParams,
    `https://${domain}`
  );
  const hasMore = answered.length > most;
  const data = hasMore ? answered.slice(0, most) : answered;

  const result: SearchResponse = {
    data: asSelected(data),
    is_sample: hasMore,
    returned_rows: data.length,
    has_more: hasMore
  };
  if (hasMore) {
    result.next_offset = offset + data.length;
    if (limit === 'all') {
      result.limit_note = `"all" returns at most ${formatCount(cap)} rows per call, and more remain. Continue from next_offset.`;
    } else if (limit !== undefined && limit > cap) {
      result.limit_note = `Results limited to ${formatCount(cap)} rows per call (requested ${formatCount(limit)}). Continue from next_offset.`;
    }
  }
  // Only a phrase that may have matched nothing needs the count of matching rows (`noMatchNote`).
  if (q && data.length <= 1) {
    Object.assign(result, noMatchNote(params, await getRowCount({ datasetId, domain, where, q }), data.length));
  }
  return result;
}

// Enhanced search handler with pagination and metadata
export async function handleSearch(params: SearchParams): Promise<SearchResponse> {
  const {
    datasetId,
    domain,
    soqlQuery,
    limit,
    offset = 0,
    select,
    where,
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
    // A statement sent as written may still stop at the portal's own limit.
    const hasMore = clamped ? cut : data.length === MAX_ROWS;

    const result: SearchResponse = {
      data: onlySelectedColumns(data, soqlQuery),
      is_sample: false,
      returned_rows: data.length,
      ...(hasMore ? {} : { total_rows: data.length }), // Not known when more remain: no count is sent
      has_more: hasMore,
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

  if (returnsFewerThanMatch(asStatement(params))) {
    return searchGroups(params, MAX_RAW_ROWS, asSelected);
  }

  // Get total row count first
  const totalRows = await getRowCount({ datasetId, domain, where, q });
  
  // Determine fetch strategy
  const requestAll = limit === 'all';
  // A limit above the cap is reduced to it, and the result says so when the cap left rows out.
  const userLimit = typeof limit === 'number' ? Math.min(limit, MAX_RAW_ROWS) : undefined;
  const reduced = (returnedRows: number) =>
    typeof limit === 'number' && limit > MAX_RAW_ROWS && totalRows - offset > MAX_RAW_ROWS && returnedRows >= MAX_RAW_ROWS
      ? {
          limit_note: `Results limited to ${formatCount(MAX_RAW_ROWS)} rows per call (requested ${formatCount(limit)}). Use aggregation (GROUP BY) to analyze the full dataset, or page with offset.`
        }
      : {};

  // Case 1: Small dataset, or a specific limit, within the cap
  if (totalRows <= MAX_ROWS && !requestAll && (userLimit ?? totalRows) <= MAX_RAW_ROWS) {
    const apiParams = {
      $limit: userLimit ?? totalRows,
      $offset: offset,
      ...clausesOf(params)
    };
    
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
      const apiParams = {
        $limit: batchSize,
        $offset: currentOffset,
        ...clausesOf(params)
      };
      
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
  const apiParams = {
    $limit: Math.min(previewLimit, MAX_ROWS),
    $offset: offset,
    ...clausesOf(params)
  };
  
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