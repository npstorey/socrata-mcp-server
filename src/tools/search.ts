import { fetchFromSocrataApi } from '../utils/api.js';
import { onlySelectedColumns } from '../utils/selected-columns.js';
import { ErrorCode, McpError } from '../utils/mcp-errors.js';
import { limitTo, ownPage, pageWordIn } from '../utils/soql-limit.js';
import { groupsItsRows, returnsFewerThanMatch } from '../utils/soql-shape.js';

// Constants for Socrata API limits
export const MAX_ROWS = 50000; // Socrata per-request hard limit
export const DEFAULT_PREVIEW_ROWS = 1000; // Default preview size for large datasets
// The most rows one query returns (#77): the cap on `limit`, on "all", and on a SoQL statement.
// 10,000 is what the skill guidance tells a model never to exceed in one call. A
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

// Response type with metadata
export interface SearchResponse {
  data: any[];
  is_sample: boolean;
  returned_rows: number;
  /** Every row the query has, across pages. Left out when this reply does not know it (#119). */
  total_rows?: number;
  /** Whether more rows remain than were returned. Left out when this reply does not say (#121). */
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

/**
 * The column a portal answers `count(*)` in. It is named after the function, with a number added when
 * the dataset has a column named `count` (#129). No alias is asked for instead: a `where` may name a
 * column of the dataset, and an alias of that name would stand for the aggregate there.
 */
const COUNT_COLUMN = /^count(_\d+)?$/;

/**
 * How many rows match. `count(*)` always answers one row, so an answer that holds no count is not a
 * count of 0: something in the request removed it, and the call ends here (#126).
 */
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
  const response = await fetchFromSocrataApi<Record<string, unknown>[]>(
    `/resource/${datasetId}.json`,
    apiParams,
    baseUrl
  );
  
  const column = Object.keys(response[0] ?? {}).find((name) => COUNT_COLUMN.test(name));
  const count = String(column === undefined ? '' : response[0][column]);
  if (!/^\d+$/.test(count)) {
    throw new McpError(
      ErrorCode.InvalidParams,
      "The total could not be read: the portal's answer to the count of matching rows holds no count, so no rows are returned. If where holds more than conditions, send only conditions there and page with the limit and offset parameters, or send a full statement in query."
    );
  }
  return parseInt(count, 10);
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

/**
 * Refuse a clause that holds a LIMIT or OFFSET of its own (#126). The server writes the page after the
 * clauses, and counts with `where` alone, so page text in one is refused by the portal, or makes the
 * total one of other rows than the reply holds.
 */
function refusePageText({ select, where, group, having, order }: SearchParams): void {
  for (const [name, clause] of Object.entries({ select, where, group, having, order })) {
    const word = pageWordIn(clause ?? '');
    if (word) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `${name} holds ${word === 'LIMIT' ? 'a LIMIT' : 'an OFFSET'}, which it does not take, so nothing was sent to the portal. Use the limit and offset parameters, or send a full statement in query.`
      );
    }
  }
}

/** The clauses that decide whether a query returns the rows that match, or fewer made from them. */
function asStatement({ select, where, group, having }: SearchParams): string {
  return [`SELECT ${select ?? '*'}`, where && `WHERE ${where}`, group && `GROUP BY ${group}`, having && `HAVING ${having}`]
    .filter(Boolean)
    .join('\n');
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

  // A full SoQL statement returns the rows its LIMIT asks for, up to the cap. It is sent asking for
  // one row more, which says whether more remain (#116, #121) with no count sent.
  if (soqlQuery && soqlQuery.trim().length > 0) {
    const { rows: own, ofLastPart, offset: skipped } = ownPage(soqlQuery);
    const most = Math.min(own ?? MAX_RAW_ROWS, MAX_RAW_ROWS);

    const apiParams: Record<string, unknown> = {
      $query: limitTo(soqlQuery, most + 1)
    };

    const baseUrl = `https://${domain}`;
    const answered = await fetchFromSocrataApi<Record<string, unknown>[]>(
      `/resource/${datasetId}.json`,
      apiParams,
      baseUrl
    );
    const hasMore = answered.length > most;
    const data = hasMore ? answered.slice(0, most) : answered;
    // A LIMIT on the last part of a union may have left rows out, and one row more would be a row of
    // that part, not of the whole: neither field is stated then.
    // The total of a last page is the rows its OFFSET skips and its own (#124). An empty page after an
    // OFFSET may stand past the end, so it says nothing of the total; nor does an OFFSET that is not certain.
    const counted = skipped !== undefined && (skipped === 0 || data.length > 0);
    const whole = ofLastPart !== undefined ? {} : { ...(counted ? { total_rows: skipped + data.length } : {}), has_more: false };

    const result: SearchResponse = {
      data: onlySelectedColumns(data, soqlQuery),
      is_sample: false,
      returned_rows: data.length,
      ...(hasMore ? { has_more: true } : whole),
      ...notAppliedNote(notApplied)
    };

    if (hasMore && own !== most) {
      const limited = `Results limited to ${formatCount(MAX_RAW_ROWS)} rows (${own === undefined ? 'safety default' : `requested ${formatCount(own)}`}).`;
      const next = groupsItsRows(soqlQuery)
        ? 'To read the rest, page with ORDER BY, LIMIT and OFFSET in the statement.'
        : `Use aggregation (GROUP BY) to analyze the full dataset${own === undefined ? ', or add an explicit LIMIT if you need fewer rows' : ''}.`;
      result.limit_note = `${limited} ${next}`;
    }

    return result;
  }

  refusePageText(params);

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