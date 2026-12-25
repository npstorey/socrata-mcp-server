import { z } from 'zod';
// import { zodToJsonSchema, type JsonSchema7Type } from 'zod-to-json-schema'; // No longer using zodToJsonSchema
import { type JsonSchema7Type } from 'zod-to-json-schema'; // Keep for typing if manually constructing
import { Tool } from '@modelcontextprotocol/sdk/types.js'; // Suffix needed
import { McpError, ErrorCode } from '../utils/mcp-errors.js';
import { getDefaultDomain, resolvePortalDomain, NO_DEFAULT_PORTAL } from '../utils/portal-config.js';
import {
  fetchFromSocrataApi,
  DatasetMetadata,
  CategoryInfo,
  TagInfo,
  ColumnInfo
} from '../utils/api.js';
import axios from 'axios';
import { allowanceMs, timeBounds } from '../utils/call-budget.js';
import { isSoqlStatement } from '../utils/soql-statement.js';
import { handleSearch, maxRawRows } from './search.js';
import { retrieveDocuments } from './document-retrieval.js';
// import { McpToolHandlerContext } from '@modelcontextprotocol/sdk/types.js'; // Removed incorrect import

/**
 * The SDK's `Tool` type describes only the wire shape returned by tools/list;
 * it has no handler member. This repo keeps each tool's implementation next to
 * its wire definition, so pair them in a local type (#47). The handler is
 * invoked from src/index.ts and is never included in tools/list responses.
 */
export type ToolWithHandler = Tool & {
  handler: (params: Record<string, unknown>) => Promise<unknown>;
};

// The portal a call addresses is resolved per call by ../utils/portal-config.js: the one the
// call names, else the configured default, else a refusal (server#63). src/index.ts resolves
// through the same module rather than naming a portal in literal text (server#61). These say,
// per tool, what a caller does instead when refused.
const GET_DATA_NAMES_A_PORTAL = 'Pass "domain" with the host of the Socrata portal to query, then call again.';
const FETCH_NAMES_A_PORTAL =
  "Use an identifier that names its portal: dataset:<portal-host>:<dataset-id>, record:<portal-host>:<dataset-id>:<row-id>, or the dataset's URL on its portal.";
const SEARCH_NAMES_A_PORTAL =
  'search takes no portal argument, so it runs only against a configured default. To find datasets on a portal you name, call get_data with type "catalog", a "query", and "domain" set to that portal\'s host.';

// Handler for catalog functionality
async function handleCatalog(params: {
  query?: string;
  domain?: string;
  limit?: number;
  offset?: number;
}): Promise<DatasetMetadata[]> {
  const { query, limit = 10, offset = 0 } = params;
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const apiParams: Record<string, unknown> = {
    limit,
    offset,
    search_context: domain // Add search_context parameter with the domain
  };

  if (query) {
    apiParams.q = query;
  }

  const baseUrl = `https://${domain}`;
  const response = await fetchFromSocrataApi<{ results: any[] }>(
    '/api/catalog/v1',
    apiParams,
    baseUrl
  );

  // Map the nested structure to our DatasetMetadata interface
  return response.results.map((result: any) => ({
    id: result.resource?.id || result.id,
    name: result.resource?.name || result.name,
    description: result.resource?.description || result.description,
    datasetType: result.resource?.type || result.type,
    category: result.classification?.domain_category,
    tags: result.classification?.domain_tags || [],
    createdAt: result.resource?.createdAt,
    updatedAt: result.resource?.updatedAt,
    ...result.resource // Include any other fields
  } as DatasetMetadata));
}

// Handler for categories functionality
async function handleCategories(params: {
  domain?: string;
}): Promise<CategoryInfo[]> {
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const apiParams: Record<string, unknown> = {
    search_context: domain // Add search_context parameter with the domain
  };

  const baseUrl = `https://${domain}`;

  try {
    // First try the standard domain_categories endpoint
    const response = await fetchFromSocrataApi<CategoryInfo[]>(
      '/api/catalog/v1/domain_categories',
      apiParams,
      baseUrl
    );

    // If we get a valid array response, return it
    if (Array.isArray(response) && response.length > 0) {
      return response;
    }

    // Otherwise, try the alternate approach with only=categories parameter
    const altResponse = await fetchFromSocrataApi<{categories: CategoryInfo[]}>(
      '/api/catalog/v1',
      { ...apiParams, only: 'categories' },
      baseUrl
    );

    return altResponse.categories || [];
  } catch (error) {
    // If the primary endpoint fails, try the alternate approach
    try {
      const altResponse = await fetchFromSocrataApi<{categories: CategoryInfo[]}>(
        '/api/catalog/v1',
        { ...apiParams, only: 'categories' },
        baseUrl
      );

      return altResponse.categories || [];
    } catch {
      // If both approaches fail, rethrow the original error
      throw error;
    }
  }
}

// Handler for tags functionality
async function handleTags(params: {
  domain?: string;
}): Promise<TagInfo[]> {
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const apiParams: Record<string, unknown> = {
    search_context: domain // Add search_context parameter with the domain
  };

  const baseUrl = `https://${domain}`;

  try {
    // First try the standard domain_tags endpoint
    const response = await fetchFromSocrataApi<TagInfo[]>(
      '/api/catalog/v1/domain_tags',
      apiParams,
      baseUrl
    );

    // If we get a valid array response, return it
    if (Array.isArray(response) && response.length > 0) {
      return response;
    }

    // Otherwise, try the alternate approach with only=tags parameter
    const altResponse = await fetchFromSocrataApi<{tags: TagInfo[]}>(
      '/api/catalog/v1',
      { ...apiParams, only: 'tags' },
      baseUrl
    );

    return altResponse.tags || [];
  } catch (error) {
    // If the primary endpoint fails, try the alternate approach
    try {
      const altResponse = await fetchFromSocrataApi<{tags: TagInfo[]}>(
        '/api/catalog/v1',
        { ...apiParams, only: 'tags' },
        baseUrl
      );

      return altResponse.tags || [];
    } catch {
      // If both approaches fail, rethrow the original error
      throw error;
    }
  }
}

// Handler for dataset metadata functionality
async function handleDatasetMetadata(params: {
  datasetId: string;
  domain?: string;
}): Promise<Record<string, unknown>> {
  const { datasetId } = params;
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const baseUrl = `https://${domain}`;
  const response = await fetchFromSocrataApi<Record<string, unknown>>(
    `/api/views/${datasetId}`,
    {},
    baseUrl
  );

  return response;
}

// Handler for column information functionality
async function handleColumnInfo(params: {
  datasetId: string;
  domain?: string;
}): Promise<ColumnInfo[]> {
  const { datasetId } = params;
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const baseUrl = `https://${domain}`;
  const response = await fetchFromSocrataApi<ColumnInfo[]>(
    `/api/views/${datasetId}/columns`,
    {},
    baseUrl
  );

  return response;
}

// Handler for metrics — derives stats from the metadata endpoint.
// Socrata has no dedicated public metrics API, so we extract useful stats
// from /api/views/{id} (view count, timestamps, etc.) and a COUNT(*) query
// for the actual row count.
async function handleMetrics(params: {
  datasetId: string;
  domain?: string;
}): Promise<Record<string, unknown>> {
  const { datasetId } = params;
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const baseUrl = `https://${domain}`;

  // Fetch metadata and row count in parallel.
  // Row count uses a direct GET to avoid the SODA3 POST routing in fetchFromSocrataApi.
  const [metadata, countResult] = await Promise.all([
    fetchFromSocrataApi<Record<string, unknown>>(
      `/api/views/${datasetId}`,
      {},
      baseUrl
    ),
    // Held to the call's time like every other request (#79); a count that runs past it is left out.
    axios.get<Record<string, unknown>[]>(
      `${baseUrl}/resource/${datasetId}.json`,
      { params: { '$select': 'count(*) as count', '$limit': 1 }, ...timeBounds(Math.max(1, allowanceMs())) }
    ).then(res => res.data).catch(() => null)
  ]);

  const rowCount = countResult?.[0]?.count ?? null;

  return {
    id: datasetId,
    name: metadata.name,
    rowCount,
    viewCount: metadata.viewCount,
    downloadCount: metadata.downloadCount,
    createdAt: metadata.createdAt,
    rowsUpdatedAt: metadata.rowsUpdatedAt,
    metadataUpdatedAt: metadata.metadataUpdatedAt,
    dataUpdatedAt: metadata.dataUpdatedAt,
    category: metadata.category,
    attribution: metadata.attribution,
    owner: (metadata as any).owner?.displayName,
    numberOfComments: metadata.numberOfComments,
  };
}

// Handler for data access functionality (preserved for backward compatibility)
async function handleDataAccess(params: {
  datasetId: string;
  domain?: string;
  soqlQuery?: string;
  limit?: number;
  offset?: number;
  select?: string;
  where?: string;
  order?: string;
  group?: string;
  having?: string;
  q?: string;
}): Promise<Record<string, unknown>[]> {
  const {
    datasetId,
    soqlQuery,
    limit = 10,
    offset = 0,
    select,
    where,
    order,
    group,
    having,
    q
  } = params;
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  const apiParams: Record<string, unknown> = {};

  if (soqlQuery && soqlQuery.trim().length > 0) {
    apiParams.$query = soqlQuery;
  } else {
    apiParams.$limit = limit;
    apiParams.$offset = offset;
    if (select) apiParams.$select = select;
    if (where) apiParams.$where = where;
    if (order) apiParams.$order = order;
    if (group) apiParams.$group = group;
    if (having) apiParams.$having = having;
    if (q) apiParams.$q = q;
  }

  const baseUrl = `https://${domain}`;
  const response = await fetchFromSocrataApi<Record<string, unknown>[]>(
    `/resource/${datasetId}.json`,
    apiParams,
    baseUrl
  );

  return response;
}

// Zod schemas for different tool types

// Search tool schema - matches OpenAI requirements (single query string)
export const searchToolZodSchema = z.object({
  query: z.string().min(1, 'Query is required').describe('Search query string')
});

// Fetch tool schema - matches OpenAI requirements (single ID string)
export const fetchToolZodSchema = z.object({
  id: z.string().min(1, 'Document ID is required').describe('Identifier returned from the search tool')
});

// A blank string in an optional field reads as absent (#76). Some models fill every optional
// argument they are shown and leave the ones they do not need as "" (measured 2026-10-11:
// gpt-5.4 and gpt-6.1-sol, on every call). The advertised schema sets no minimum length, so ""
// is a value a client was allowed to send; this schema used to refuse it. Whitespace counts as
// blank. A value that is present is still checked by the field's own schema.
const blankAsAbsent = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

function optionalField<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess(blankAsAbsent, schema.optional());
}

// A whole number by zod 3's `.int()` rule, `Number.isInteger` (#84). Zod 4's `.int()` also refuses an
// integer beyond ±(2^53 − 1), which zod 3 accepted; this keeps what `limit` and `offset` accept as it
// was, and keeps zod 3's wording for a number that is not whole.
const WHOLE_NUMBER = { message: 'Expected integer, received float' };

// 1️⃣ Zod definition for the Socrata tool's parameters.
// This is used by the MCP SDK to parse/validate parameters from the client.
export const socrataToolZodSchema = z.object({
  type: z.enum(['catalog','metadata','query','metrics'])
         .describe('Operation to perform'),
  query: optionalField(z.string())
         .describe('General search phrase OR a full SoQL query string. If this is a full SoQL query (e.g., starts with SELECT), other SoQL parameters like select, where, q might be overridden or ignored by the handler in favor of the full SoQL query. If it\'s a search phrase, it will likely be used for a full-text search ($q parameter to Socrata).'),
  // Optional parameters - these should also be in jsonParameters if they are to be exposed to the client
  // No portal example here: this schema is used only to parse incoming
  // arguments, never advertised, so it must not carry a domain snapshotted at
  // module-load time. The advertised copy is jsonParameters.properties.domain.
  domain: optionalField(z.string()).describe('The Socrata domain to query; defaults to the configured portal (DATA_PORTAL_URL) when one is set, and a call without one is refused when none is'),
  portal: optionalField(z.string()).describe('Alias for domain — the Socrata portal domain'),
  limit: optionalField(z.union([z.coerce.number().refine(Number.isInteger, WHOLE_NUMBER).positive(), z.literal('all')])).describe('Number of results to return, or "all"; a query returns at most MAX_RAW_ROWS rows per call (handleSearch)'),
  offset: optionalField(z.number().refine(Number.isInteger, WHOLE_NUMBER).nonnegative()).describe('Offset for pagination'),
  select: optionalField(z.string()).describe('SoQL SELECT clause'),
  where: optionalField(z.string()).describe('SoQL WHERE clause'),
  order: optionalField(z.string()).describe('SoQL ORDER BY clause'),
  group: optionalField(z.string()).describe('SoQL GROUP BY clause'),
  having: optionalField(z.string()).describe('SoQL HAVING clause'),
  dataset_id: optionalField(z.string()).describe('Dataset ID (for metadata, metrics, data-access)'),
  q: optionalField(z.string()).describe('Full-text search query within the dataset (used in data access)')
});

// Infer the type from the Zod schema for use in the handler
export type SocrataToolParams = z.infer<typeof socrataToolZodSchema>;
export type SearchToolParams = z.infer<typeof searchToolZodSchema>;
export type FetchToolParams = z.infer<typeof fetchToolZodSchema>;

// 2️⃣ Manually defined JSON Schema (conforming to JsonSchema7Type)
// This defines how the tool's parameters are presented to the MCP client (e.g., in MCP Inspector).
const jsonParameters: any = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['catalog', 'metadata', 'query', 'metrics'],
      description: 'Operation to perform'
    },
    query: {
      type: 'string',
      description: 'General search phrase OR a full SoQL query string. If this is a full SoQL query (e.g., starts with SELECT), other SoQL parameters like select, where, q might be overridden or ignored by the handler in favor of the full SoQL query. If it\'s a search phrase, it will likely be used for a full-text search ($q parameter to Socrata).'
    },
    // Optional parameters reflected from socrataToolZodSchema
    domain: {
      type: 'string',
      // A getter for the same reason SEARCH_TOOL's description is one: this
      // object is serialized into tools/list on every request, and the example
      // has to be the portal this server is actually configured for — or, when it is configured
      // for none, say so, and that the argument is then required.
      get description() {
        const domain = getDefaultDomain();
        return domain
          ? `The Socrata domain to query; defaults to the portal this server is configured for (${domain})`
          : `The Socrata domain to query: the host of the portal this call is about. Required on every call, because this server has ${NO_DEFAULT_PORTAL}; a call without one is refused.`;
      }
    },
    portal: {
      type: 'string',
      description: 'Alias for domain — the Socrata portal domain'
    },
    limit: {
      type: 'string',
      // A getter so the cap it states is the one handleSearch applies (MAX_RAW_ROWS, #77).
      get description() {
        const cap = maxRawRows().toLocaleString('en-US');
        return `Number of results to return (e.g., "10", "100"), or "all". For type "query", at most ${cap} rows per call: a larger number is reduced to ${cap}, and "all" returns up to ${cap} rows, with next_offset when more remain.`;
      }
    },
    offset: {
      type: 'integer',
      description: 'Offset for pagination'
    },
    select: {
      type: 'string',
      description: 'SoQL SELECT clause'
    },
    where: {
      type: 'string',
      description: 'SoQL WHERE clause'
    },
    order: {
      type: 'string',
      description: 'SoQL ORDER BY clause'
    },
    group: {
      type: 'string',
      description: 'SoQL GROUP BY clause'
    },
    having: {
      type: 'string',
      description: 'SoQL HAVING clause'
    },
    dataset_id: {
      type: 'string',
      description: 'Dataset ID (for metadata, column-info, data-access)'
    },
    q: {
      type: 'string',
      description: 'Full-text search query within the dataset (used in data access)'
    }
  },
  required: ['type']
};

// JSON schemas for the new tools
const searchJsonParameters: any = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: {
      type: 'string',
      description: 'Search query for full-text search'
    }
  },
  required: ['query']
};

const fetchJsonParameters: any = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: {
      type: 'string',
      description: 'Identifier returned by the search tool'
    }
  },
  required: ['id']
};

// 3️⃣ Tool uses the manually crafted JSON schema
export const UNIFIED_SOCRATA_TOOL: ToolWithHandler = {
  name: 'get_data',
  description: 'A unified tool to interact with Socrata open-data portals.',
  inputSchema: jsonParameters,  // Latest MCP spec uses 'inputSchema'
  // Assert the handler type to satisfy the generic Tool.handler signature.
  // The actual call from src/index.ts will provide the correctly typed SocrataToolParams.
  handler: handleSocrataTool as (params: Record<string, unknown>) => Promise<unknown>
};

// New search tool that returns only id/score pairs.
// `title` and `description` are getters, not literals: the handler behind them
// resolves the portal from DATA_PORTAL_URL at call time, so the text a model
// reads has to resolve it at read time too. A literal built at module load
// would also read the environment before src/index.ts runs dotenv.config().
export const SEARCH_TOOL: ToolWithHandler = {
  name: 'search',
  get title() {
    const domain = getDefaultDomain();
    return domain ? `Search ${domain}` : `Search (${NO_DEFAULT_PORTAL})`;
  },
  get description() {
    const domain = getDefaultDomain();
    return domain
      ? `Search the open data portal this server is configured for (${domain}) and return matching dataset IDs`
      : `Search a configured default portal and return matching dataset IDs. This server has ${NO_DEFAULT_PORTAL}, so search is refused; to find datasets on a portal you name, use get_data with type "catalog", a "query" and that portal's host as "domain".`;
  },
  inputSchema: searchJsonParameters,  // Latest MCP spec uses 'inputSchema'
  handler: handleSearchTool as (params: Record<string, unknown>) => Promise<unknown>
};

// New document retrieval tool
export const FETCH_TOOL: ToolWithHandler = {
  name: 'fetch',
  get title() {
    const domain = getDefaultDomain();
    return domain ? `Fetch Document from ${domain}` : 'Fetch Document';
  },
  get description() {
    const domain = getDefaultDomain();
    return domain
      ? `Retrieve full dataset metadata or record content from the open data portal this server is configured for (${domain})`
      : `Retrieve full dataset metadata or record content from a Socrata open data portal. This server has ${NO_DEFAULT_PORTAL}, so the identifier must name its portal: dataset:<portal-host>:<dataset-id>, record:<portal-host>:<dataset-id>:<row-id>, or the dataset's URL.`;
  },
  inputSchema: fetchJsonParameters,
  handler: handleFetchTool as (params: Record<string, unknown>) => Promise<unknown>
};

// The parameters a full SoQL statement in `query` leaves unapplied.
const BESIDE_A_STATEMENT = ['q', 'select', 'where', 'group', 'having', 'order', 'limit', 'offset'] as const;

/** Those of them in `params` with a value: the call's own, before any default is filled in (#116). */
function sentBesideAStatement(params: SocrataToolParams): string[] {
  return BESIDE_A_STATEMENT.filter((name) => String(params[name] ?? '').trim() !== '');
}

/** The refusal of a `field` whose text is not a dataset id (#121). It does not repeat the text. */
function notADatasetId(field: string): McpError {
  return new McpError(
    ErrorCode.InvalidParams,
    `${field} is not a dataset id. A dataset id is four letters or digits, a hyphen, and four more, as in abcd-1234. To find one, call get_data with type "catalog" and a search phrase in query.`
  );
}

/** The dataset id that `text` is, without the spaces around it (#124). Undefined when it is not one. */
function datasetIdIn(text: string): string | undefined {
  const id = text.trim();
  return STRICT_DATASET_ID_REGEX.test(id) ? id : undefined;
}

/** The dataset id in `dataset_id`. Undefined without one; any other text there is refused. */
function givenDatasetId({ dataset_id: given }: Partial<SocrataToolParams>): string | undefined {
  if (!given) return undefined;
  const id = datasetIdIn(given);
  if (!id) throw notADatasetId('dataset_id');
  return id;
}

/** The dataset a `metadata` or `metrics` call names: in `dataset_id`, or without one in `query`. */
function datasetNamed(params: Partial<SocrataToolParams>): string {
  const given = givenDatasetId(params);
  if (given) return given;
  if (!params.query) throw new McpError(ErrorCode.InvalidParams, `dataset_id is required for type=${params.type}`);
  const id = datasetIdIn(params.query);
  if (!id) throw notADatasetId('With no dataset_id, query names the dataset, and it');
  return id;
}

// Main handler function that dispatches to specific handlers based on type
// It now expects parameters already parsed by the MCP SDK according to socrataToolZodSchema.
export async function handleSocrataTool(
  rawParams: SocrataToolParams | any
  // context?: McpToolHandlerContext // Context removed for now to align with Tool.handler type
): Promise<unknown> {
  // Map old parameter names and aliases for backward compatibility
  const params: SocrataToolParams = {
    ...rawParams,
    dataset_id: rawParams.dataset_id || rawParams.datasetId,
    // Accept 'portal' as alias for 'domain'
    domain: rawParams.domain || rawParams.portal
  };

  const type = params.type; // Directly use the parsed 'type'

  // Every operation type addresses exactly one portal: the one this call names (`domain`, or
  // its alias `portal`), else the configured default. With neither, the call is refused here,
  // before any branch can make a request.
  const domain = resolvePortalDomain(params.domain, GET_DATA_NAMES_A_PORTAL);

  // Use a mutable copy for potential modifications like adding default limit/offset.
  const modifiableParams: Partial<SocrataToolParams> = { ...params, domain };

  // Default for limit/offset might apply to 'catalog' and 'query' (data-access)
  if (modifiableParams.limit === undefined && (type === 'catalog' || type === 'query')) {
    modifiableParams.limit = 10;
  }
  if (modifiableParams.offset === undefined && (type === 'catalog' || type === 'query')) {
    modifiableParams.offset = 0;
  }

  switch (type) {
    case 'catalog':
      // Pass all relevant params from modifiableParams
      // Handle 'all' limit by converting to a large number for catalog
      const catalogLimit = modifiableParams.limit === 'all' ? 1000 : 
                          typeof modifiableParams.limit === 'number' ? modifiableParams.limit : 10;
      return handleCatalog({ 
        query: modifiableParams.query, 
        domain, 
        limit: catalogLimit, 
        offset: modifiableParams.offset 
      });
    case 'metadata':
      return handleDatasetMetadata({
        datasetId: datasetNamed(params),
        domain
      });
    case 'query': // This corresponds to 'data-access'
      const {
        query: queryField,
        limit: limitField,
        offset: offsetField,
        select: selectField,
        where: whereField,
        order: orderField,
        group: groupField,
        having: havingField,
        q: zodQ
      } = modifiableParams;

      const isStatement = queryField !== undefined && isSoqlStatement(queryField);

      // A `query` beside no dataset_id names the dataset when it is a dataset id, and only then (#119).
      const effectiveDatasetId = givenDatasetId(params) ?? (queryField ? datasetIdIn(queryField) : undefined);
      if (!effectiveDatasetId) {
        throw new McpError(
          ErrorCode.InvalidParams,
          'Dataset ID (from dataset_id field, or from query field if not a SoQL SELECT) is required for type=query operation.'
        );
      }

      let passAsSoqlQuery: string | undefined = undefined;
      let passAsSelect = selectField;
      let passAsWhere = whereField;
      let passAsOrder = orderField;
      let passAsGroup = groupField;
      let passAsHaving = havingField;
      let passAsQ = zodQ;

      if (isStatement) {
        passAsSoqlQuery = queryField;
        passAsSelect = undefined;
        passAsWhere = undefined;
        passAsOrder = undefined;
        passAsGroup = undefined;
        passAsHaving = undefined;
        passAsQ = undefined;
        console.log('[handleSocrataTool] Received full SoQL query in "query" field; ignoring q/select/where/group/having/order/limit/offset parameters.');
      } else if (queryField && queryField.trim().toLowerCase() !== effectiveDatasetId.toLowerCase()) {
        // A `query` that is the dataset id names the dataset; any other is a search phrase. Beside
        // `q`, both are sent: a row matches when it holds every word.
        passAsQ = [...new Set([queryField.trim(), zodQ?.trim()])].filter(Boolean).join(' ');
        console.log('[handleSocrataTool] Treating "query" field as general search term mapped to $q parameter.');
      }

      return handleSearch({
        datasetId: effectiveDatasetId,
        domain,
        soqlQuery: passAsSoqlQuery,
        limit: limitField as number | 'all' | undefined,
        offset: offsetField,
        select: passAsSelect,
        where: passAsWhere,
        order: passAsOrder,
        group: passAsGroup,
        having: passAsHaving,
        q: passAsQ,
        notApplied: isStatement ? sentBesideAStatement(params) : []
      });
    case 'metrics':
      return handleMetrics({
        datasetId: datasetNamed(params),
        domain
      });
    default:
      const exhaustiveCheck: never = type;
      throw new Error(`Unknown Socrata operation type: ${exhaustiveCheck}. Supported types are catalog, metadata, query, metrics.`);
  }
}

// Export for backward compatibility (we'll remove this later)
export const handleCatalogTool = handleCatalog;
export const handleCategoriesTool = handleCategories;
export const handleTagsTool = handleTags;
export const handleDatasetMetadataTool = handleDatasetMetadata;
export const handleColumnInfoTool = handleColumnInfo;
export const handleDataAccessTool = handleDataAccess;

const STRICT_DATASET_ID_REGEX = /^[a-z0-9]{4}-[a-z0-9]{4}$/i;
const DATASET_ID_IN_PATH_REGEX = /[a-z0-9]{4}-[a-z0-9]{4}/i;

interface ParsedFetchIdentifier {
  kind: 'dataset' | 'record';
  domain: string;
  datasetId: string;
  recordId?: string;
}

function tryParseUrlIdentifier(input: string): ParsedFetchIdentifier | null {
  try {
    const url = new URL(input);
    // `data.example.gov:abcd-1234` parses as a URL whose scheme is the host and whose hostname
    // is empty. Returning that empty domain let the fetch handler fill it with the default
    // portal — a portal the call did not name. Leave it to the `<domain>:<dataset-id>` branch.
    if (!url.hostname || !/^https?:$/.test(url.protocol) || url.username || url.password) {
      return null;
    }
    const datasetMatch = url.pathname.match(DATASET_ID_IN_PATH_REGEX);
    if (!datasetMatch) {
      return null;
    }

    const datasetId = datasetMatch[0].toLowerCase();
    const domain = url.host.toLowerCase();

    let recordId: string | undefined;
    const rowMatch = url.pathname.match(/row\/(row-[^\/?]+|[^\/?]+)/i);
    if (rowMatch && rowMatch[1]) {
      recordId = decodeURIComponent(rowMatch[1]);
    } else {
      const recordParam =
        url.searchParams.get('row_id') ??
        url.searchParams.get('record_id') ??
        url.searchParams.get('rowid');
      if (recordParam) {
        recordId = recordParam;
      }
    }

    return {
      kind: recordId ? 'record' : 'dataset',
      domain,
      datasetId,
      recordId
    };
  } catch {
    return null;
  }
}

function parseFetchIdentifier(rawId: string): ParsedFetchIdentifier {
  const trimmed = rawId.trim();
  if (!trimmed) {
    throw new McpError(ErrorCode.InvalidParams, 'Document ID is required');
  }

  if (trimmed.startsWith('dataset:') || trimmed.startsWith('record:')) {
    // The dataset id is found by its shape: a portal's scheme or port adds a colon of its own (#129).
    const parts = /^(dataset|record):(.+?):([a-z0-9]{4}-[a-z0-9]{4})(?::(.*))?$/i.exec(trimmed);
    const kind = trimmed.split(':')[0] as 'dataset' | 'record';
    const [domain, datasetId, recordId] = parts?.slice(2) ?? [];

    if (!domain || !datasetId) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Fetch identifier must include domain and dataset ID'
      );
    }

    if (kind === 'record' && !recordId) {
      throw new McpError(
        ErrorCode.InvalidParams,
        'Record fetch identifier must include the row identifier'
      );
    }

    return {
      kind,
      domain: resolvePortalDomain(domain, FETCH_NAMES_A_PORTAL),
      datasetId: datasetId.toLowerCase(),
      recordId
    };
  }

  let parsed = tryParseUrlIdentifier(trimmed);
  if (!parsed && trimmed.includes('/') && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    parsed = tryParseUrlIdentifier(`https://${trimmed}`);
  }
  if (parsed) {
    return parsed;
  }

  // A bare dataset id, or `<dataset-id>:<row-id>`, names no portal: it resolves against the
  // configured default, and with none configured the call is refused before any request.
  if (STRICT_DATASET_ID_REGEX.test(trimmed)) {
    return {
      kind: 'dataset',
      domain: resolvePortalDomain(undefined, FETCH_NAMES_A_PORTAL),
      datasetId: trimmed.toLowerCase()
    };
  }

  const colonParts = trimmed.split(':');
  if (colonParts.length === 2) {
    const [first, second] = colonParts;
    if (STRICT_DATASET_ID_REGEX.test(first) && second) {
      return {
        kind: 'record',
        domain: resolvePortalDomain(undefined, FETCH_NAMES_A_PORTAL),
        datasetId: first.toLowerCase(),
        recordId: second
      };
    }
  }

  // `<portal>:<dataset-id>`, where the portal may carry its scheme or a port.
  const [, portal, id] = /^(.+):([a-z0-9]{4}-[a-z0-9]{4})$/i.exec(trimmed) ?? [];
  if (portal && (portal.includes('.') || portal.includes('localhost'))) {
    return {
      kind: 'dataset',
      domain: resolvePortalDomain(portal, FETCH_NAMES_A_PORTAL),
      datasetId: id.toLowerCase()
    };
  }

  throw new McpError(
    ErrorCode.InvalidParams,
    `Unsupported fetch identifier format: ${rawId}`
  );
}

const SEARCH_PREVIEW_ROW_LIMIT = 5;

// Fetch column metadata and preview rows for a single dataset.
// Returns partial enrichment — either field may be undefined on failure.
async function fetchEnrichment(
  datasetId: string,
  domain: string
): Promise<{
  columns?: { fieldName: string; dataTypeName: string; description?: string }[];
  preview_rows?: Record<string, unknown>[];
}> {
  const baseUrl = `https://${domain}`;

  const [columnsResult, previewResult] = await Promise.all([
    fetchFromSocrataApi<ColumnInfo[]>(
      `/api/views/${datasetId}/columns`,
      {},
      baseUrl
    ).catch(() => null),
    fetchFromSocrataApi<Record<string, unknown>[]>(
      `/resource/${datasetId}.json`,
      { $limit: SEARCH_PREVIEW_ROW_LIMIT },
      baseUrl
    ).catch(() => null)
  ]);

  const columns = columnsResult
    ? columnsResult
        .filter((col: any) => !col.flags?.includes('hidden'))
        .map((col: any) => ({
          fieldName: col.fieldName,
          dataTypeName: col.dataTypeName,
          ...(col.description ? { description: col.description } : {})
        }))
    : undefined;

  const preview_rows = previewResult
    ? previewResult.slice(0, SEARCH_PREVIEW_ROW_LIMIT)
    : undefined;

  return { columns, preview_rows };
}

// Handler for the new search tool
export async function handleSearchTool(
  rawParams: SearchToolParams | any
): Promise<{ content: { type: 'text'; text: string }[] }> {
  const { query } = searchToolZodSchema.parse(rawParams);

  // search takes only a query (its schema is the single-string shape some clients require), so a
  // call cannot name a portal. It runs against the configured default, or it is refused.
  // Socrata's cross-portal discovery endpoint was measured and not chosen: it is regional
  // (api.us.socrata.com, api.eu.socrata.com), and each region's catalogue omits the other's
  // portals, so answering through one would be a default again, a regional one.
  const domain = resolvePortalDomain(undefined, SEARCH_NAMES_A_PORTAL);
  const catalogResults = await handleCatalog({
    query,
    domain,
    limit: 10,
    offset: 0
  });

  // Build base results, then enrich in parallel
  const baseResults = catalogResults.map((dataset: any) => {
    const datasetId = dataset.resource?.id || dataset.id;
    const title = dataset.resource?.name || dataset.name || datasetId;
    const description = dataset.resource?.description || dataset.description || '';

    return {
      datasetId,
      id: `dataset:${domain}:${datasetId}`,
      title,
      url: `https://${domain}/dataset/${datasetId}`,
      snippet: typeof description === 'string' ? description.slice(0, 200) : undefined
    };
  });

  // Fetch enrichment for all results in parallel
  const enrichments = await Promise.all(
    baseResults.map(r => fetchEnrichment(r.datasetId, domain))
  );

  const results = baseResults.map((base, i) => {
    const { datasetId, ...result } = base;
    const enrichment = enrichments[i];
    return {
      ...result,
      ...(enrichment.columns ? { columns: enrichment.columns } : {}),
      ...(enrichment.preview_rows ? { preview_rows: enrichment.preview_rows } : {})
    };
  });

  const responsePayload = {
    results
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(responsePayload)
      }
    ]
  };
}

// Helper function to provide backward compatibility for document retrieval params
export async function handleFetchTool(
  rawParams: FetchToolParams | any
): Promise<{ content: { type: 'text'; text: string }[] }> {
  const { id } = fetchToolZodSchema.parse(rawParams);

  // parseFetchIdentifier returns the portal the identifier names, or the configured default for
  // an identifier that names none, or refuses. No fallback is left to apply here.
  const { kind, domain: resolvedDomain, datasetId, recordId } = parseFetchIdentifier(id);

  if (kind === 'dataset') {
    const metadata = await handleDatasetMetadata({
      datasetId,
      domain: resolvedDomain
    });

    const title = (metadata as any)?.name || datasetId;
    const description = (metadata as any)?.description || (metadata as any)?.resource?.description || '';
    const columns: ColumnInfo[] | undefined = Array.isArray((metadata as any)?.columns)
      ? (metadata as any)?.columns
      : undefined;

    const textSections = [
      typeof description === 'string' && description.trim().length > 0 ? `Description:\n${description.trim()}` : undefined,
      columns && columns.length > 0
        ? `Columns:\n${columns.map(col => `- ${col.name}${col.dataTypeName ? ` (${col.dataTypeName})` : ''}`).join('\n')}`
        : undefined
    ].filter(Boolean);

    const responseObject = {
      id,
      title,
      text: textSections.join('\n\n') || 'No description available.',
      url: `https://${resolvedDomain}/dataset/${datasetId}`,
      metadata
    };

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(responseObject)
        }
      ]
    };
  }

  // kind === 'record'
  if (!recordId) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Record IDs must include a record identifier'
    );
  }

  const documents = await retrieveDocuments({
    ids: [recordId],
    datasetId,
    domain: resolvedDomain
  });

  const document = documents[0];

  if (!document) {
    throw new McpError(
      ErrorCode.NotFound,
      `Record ${recordId} not found in dataset ${datasetId}`
    );
  }

  const title = document?.name || document?.title || `${datasetId} record ${recordId}`;

  const responseObject = {
    id,
    title,
    text: JSON.stringify(document, null, 2),
    // The dataset's page. Portals have no page for one row; `row_id` is what fetch reads back (#129).
    url: `https://${resolvedDomain}/dataset/${datasetId}?row_id=${encodeURIComponent(recordId)}`,
    metadata: {
      datasetId,
      domain: resolvedDomain
    }
  };

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(responseObject)
      }
    ]
  };
}

// Export all tools as an array (now includes all three tools)
export const SOCRATA_TOOLS = [UNIFIED_SOCRATA_TOOL, SEARCH_TOOL, FETCH_TOOL];

