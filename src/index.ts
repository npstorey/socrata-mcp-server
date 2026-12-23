#!/usr/bin/env node

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { OpenAICompatibleTransport } from './openai-compatible-transport.js';
import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import crypto from 'crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  UNIFIED_SOCRATA_TOOL,
  SEARCH_TOOL,
  FETCH_TOOL,
  socrataToolZodSchema,
  searchToolZodSchema,
  fetchToolZodSchema,
  handleSearchTool,
  handleFetchTool
} from './tools/socrata-tools.js';
import { z } from 'zod';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  InitializeRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  GetPromptRequestSchema,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  type InitializeResult
} from '@modelcontextprotocol/sdk/types.js';
import { McpError, ErrorCode } from './utils/mcp-errors.js';
import { composeSkillGuidance } from './skills/compose.js';
import { getDefaultDomain, describeConfiguredPortal, NO_DEFAULT_PORTAL } from './utils/portal-config.js';
import { installOutboundProxy } from './utils/outbound-proxy.js';
import {
  summarizeResult,
  summarizeCall,
  summarizeArgs,
  summarizeMessage,
  summarizeError,
  summarizeZodIssues,
  logName,
  logClient
} from './utils/log-summary.js';
import { withCallLimit } from './utils/call-budget.js';
import { CallerLimiter, callerAddress, isTrustedClient, limitSettings, STATEMENT_URL } from './utils/caller-limits.js';
import { SessionStore, sessionSettings } from './utils/session-bounds.js';

// NOTE(#47): the prompts/resources request schemas were previously hand-rolled
// here behind a comment claiming they were "not properly exported from SDK".
// They are exported (and were at 1.15.x too); the local copies were also what
// blew up zod type inference (TS2589) once the `any`-typed SDK shim was
// removed. Import the SDK's own schemas instead.

dotenv.config();

// After dotenv, before any portal call: HTTP_PROXY / HTTPS_PROXY / NO_PROXY,
// when set, route portal calls through a CONNECT tunnel (src/utils/outbound-proxy.ts).
// With none of them set this installs nothing.
installOutboundProxy();

/**
 * Advertised identifiers that used to name one city.
 *
 * These are the names and URIs a client addresses, not prose, so they are
 * versioned rather than interpolated: a URI that changed with `DATA_PORTAL_URL`
 * would not be an identifier at all. The pre-rename forms are still accepted so
 * a client that hardcoded one keeps working; they are simply never advertised.
 * Measured before renaming: nothing in this repository, the hub repository or
 * the website addresses them — the only consumers were this file.
 */
const RESOURCE_URIS = {
  portalOverview: 'data://portal/info/portal-overview',
  popularDatasets: 'data://portal/info/popular-datasets',
  apiGuide: 'data://portal/info/api-guide'
} as const;

const LEGACY_RESOURCE_URI_PREFIX = 'data://nyc/info/';

/** Maps a pre-rename resource URI onto its current one; passes anything else through. */
function resolveResourceUri(uri: string): string {
  return uri.startsWith(LEGACY_RESOURCE_URI_PREFIX)
    ? `data://portal/info/${uri.slice(LEGACY_RESOURCE_URI_PREFIX.length)}`
    : uri;
}

const ANALYZE_PROMPT = 'analyze_open_data';
const ANALYZE_PROMPT_LEGACY_NAME = 'analyze_nyc_data';

/**
 * Appended to a prompt body when this server has no default portal (server#63): the model has
 * to name the portal on every call, or the call is refused. Empty when a default is configured,
 * so the configured-state text is unchanged.
 */
function namePortalInstruction(portalDomain: string | undefined): string {
  return portalDomain ? '' : ' Pass the portal\'s host as "domain" on every get_data call.';
}

/**
 * Builds a Server with every tool/prompt/resource handler registered.
 *
 * Exported so a test can drive the real handlers over an in-memory transport
 * rather than rebuilding a look-alike server of its own. Before this export
 * existed, every "integration" test in `src/__tests__` constructed its own
 * `McpServer` with its own titles and descriptions, so nothing in the suite
 * ever read what this file actually returns.
 */
export async function createServer(transport?: OpenAICompatibleTransport): Promise<Server> {
  console.error('[Server] Creating Server instance...');
  
  const server = new Server(
    { name: 'socrata-mcp-server', version: '0.9.2' },
    {
      capabilities: {
        tools: {},
        prompts: {},
        resources: { subscribe: false, listChanged: true },
        // NOTE(#47): `roots` and `sampling` were previously declared here.
        // They are CLIENT capabilities (this server implements neither), and
        // 1.30.0's ServerCapabilities type rejects them - the de-shimmed
        // compiler surfaced the false advertisement (scoping report §3.4 on
        // civic-ai-tools#131). Wire-invisible removal: the initialize response
        // clients actually see is built by the hand-rolled handler below.
        experimental: {
          // Experimental capability values are objects, not booleans
          // (ServerCapabilities.experimental: Record<string, object>).
          elicit: {}
        }
      }
      // NOTE(#47): a former `authMethods: []` option was removed here. It has
      // never been part of the SDK's ServerOptions at any 1.x version (zero
      // occurrences in the SDK's types or runtime) - it was silently ignored.
      // This server requires no auth; see the /.well-known handlers in
      // startApp() for the explicit no-auth signal.
    }
  );
  
  // Track transport type for modality inference in GetPrompt
  const isHttpTransport = !!transport;

  // Store transport reference on server for initialize handler
  if (transport) {
    (server as any)._customTransport = transport;
  }

  // Wrap setRequestHandler to log all registrations and calls
  const originalSetRequestHandler = server.setRequestHandler.bind(server);
  server.setRequestHandler = function(schema: any, handler: any) {
    console.error('[Server] Registering handler for schema:', schema);
    return originalSetRequestHandler(schema, async (request: any, ...args: any[]) => {
      // A request by its method and size, never its text (#81); a tool call's shape is logged by
      // the CallTool handler below.
      console.error(`[Server] Handler called: ${summarizeMessage(request)}`);
      try {
        const result = await handler(request, ...args);
        console.error('[Server] Handler returned:', summarizeResult(result));
        return result;
      } catch (error) {
        console.error(`[Server] Handler error: ${summarizeError(error)}`);
        throw error;
      }
    });
  };

  // The client this session's initialize named, as `name/version`, for every tool-call line (#110).
  let client = 'none/none';

  // Handle Initialize - OpenAI sends this first
  try {
    server.setRequestHandler(InitializeRequestSchema, async (request) => {
      client = logClient(request.params.clientInfo?.name, request.params.clientInfo?.version);
      console.error(
        `[Server - Initialize] Request received: protocol=${/^\d{4}-\d{2}-\d{2}$/.test(String(request.params.protocolVersion)) ? request.params.protocolVersion : logName(request.params.protocolVersion)} client=${client}`
      );
      // The SDK's own rule (server/index.js `_oninitialize`): agree to the requested version
      // when the installed SDK supports it, otherwise answer the latest it supports. The SDK's
      // HTTP transport refuses any later request whose MCP-Protocol-Version is outside
      // SUPPORTED_PROTOCOL_VERSIONS, so agreeing to one would hand the client a session it
      // cannot use (#70). src/__tests__/initialize-version.test.ts drives this handler.
      const requestedVersion = request.params.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : LATEST_PROTOCOL_VERSION;
      
      // Try to get session ID from the custom transport
      let sessionId: string | undefined;
      
      if ((server as any)._customTransport) {
        // The transport should have the sessionId available after initialization
        const transport = (server as any)._customTransport;
        console.error('[Server - Initialize] Checking transport for session ID');
        
        // The SDK's StreamableHTTPServerTransport will have sessionId property after initialization
        if ((transport as any).sessionId) {
          sessionId = (transport as any).sessionId;
          console.error('[Server - Initialize] Found sessionId on transport:', sessionId);
        } else {
          // Log available properties for debugging
          console.error('[Server - Initialize] Transport properties:', Object.getOwnPropertyNames(transport));
          console.error('[Server - Initialize] Transport prototype:', Object.getOwnPropertyNames(Object.getPrototypeOf(transport)));
          
          // Check parent class properties
          const parentProto = Object.getPrototypeOf(Object.getPrototypeOf(transport));
          if (parentProto) {
            console.error('[Server - Initialize] Parent prototype properties:', Object.getOwnPropertyNames(parentProto));
          }
        }
      }
      
      // InitializeResult plus the non-standard sessionId this server has always
      // echoed in the body for the OpenAI-connector handshake (Result schemas
      // are passthrough, so the extra member is wire-legal).
      // NOTE(#47): earlier revisions decorated each capability with an invented
      // `supported: true` member (an OpenAI-connector-era artifact; `supported`
      // exists at no MCP spec revision - capability PRESENCE is the signal).
      // 1.30.0's strict ServerCapabilities type rejects it; the response now
      // matches the constructor's declared capabilities above, which is what
      // the SDK's own initialize handler would have sent.
      const response: InitializeResult & { sessionId?: string } = {
        protocolVersion: protocolVersion,
        capabilities: {
          tools: {},
          prompts: {},
          resources: { subscribe: false, listChanged: true },
          logging: {},
          experimental: {
            elicit: {}
          }
        },
        serverInfo: {
          name: 'socrata-mcp-server',
          version: '0.9.2'
        }
      };
      
      // Add sessionId to response if we have it
      if (sessionId) {
        console.error('[Server - Initialize] Adding sessionId to response body:', sessionId);
        response.sessionId = sessionId;
      } else {
        console.error('[Server - Initialize] No sessionId available to add to response body');
      }
      
      return response;
    });
  } catch (e) {
    console.error('[Server] Could not register initialize handler:', e);
  }

  // Handle ListTools
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    console.error('[Server - ListTools] Request received');
    
    const tools = [
      {
        name: 'get_data',
        title: 'Unified Socrata Access',
        description: UNIFIED_SOCRATA_TOOL.description,
        inputSchema: UNIFIED_SOCRATA_TOOL.inputSchema
      },
      {
        name: 'search',
        // Read the title from the tool definition rather than re-declaring it.
        // Two literals here named a portal this server may not be serving, and
        // they could drift from socrata-tools.ts without anything noticing.
        title: SEARCH_TOOL.title,
        description: SEARCH_TOOL.description,
        inputSchema: SEARCH_TOOL.inputSchema
      },
      {
        name: 'fetch',
        title: FETCH_TOOL.title,
        description: FETCH_TOOL.description,
        inputSchema: FETCH_TOOL.inputSchema
      }
    ];
    
    console.error(`[Server - ListTools] Returning ${tools.length} tools: get_data, search, fetch`);
    
    return { tools };
  });

  // Handle ListPrompts
  server.setRequestHandler(ListPromptsRequestSchema, async (request) => {
    console.error('[Server - ListPrompts] Request received');
    
    const portal = describeConfiguredPortal();

    const prompts = [
      {
        name: ANALYZE_PROMPT,
        title: 'Analyze Open Data',
        description: `Search and analyze datasets from ${portal}`,
        arguments: [
          {
            name: 'topic',
            description: 'The topic or dataset to analyze (e.g., "crime statistics", "restaurant inspections", "311 complaints")',
            required: true
          },
          {
            name: 'time_period',
            description: 'Time period for the analysis (e.g., "last month", "2023", "past 5 years")',
            required: false
          }
        ]
      },
      {
        name: 'find_dataset',
        title: 'Find a Dataset',
        description: `Help find specific datasets on ${portal}`,
        arguments: [
          {
            name: 'description',
            description: 'Description of the data you are looking for',
            required: true
          }
        ]
      },
      {
        name: 'compare_neighborhoods',
        title: 'Compare Neighborhoods',
        description: `Compare data across neighborhoods or districts on ${portal}`,
        arguments: [
          {
            name: 'metric',
            description: 'What metric to compare (e.g., "crime rates", "air quality", "noise complaints")',
            required: true
          },
          {
            name: 'neighborhoods',
            // "boroughs" is one city's subdivision vocabulary; whatever this
            // portal calls its areas is the caller's to supply.
            description: 'Which neighborhoods or districts to compare (comma-separated)',
            required: true
          }
        ]
      },
      {
        name: 'skill-guidance',
        title: 'Socrata Query Skill Guidance',
        description: 'Socrata query skill guidance composed for your context (web or local)',
        arguments: [
          {
            name: 'modality',
            description: 'web or local — if omitted, inferred from transport (HTTP → web, stdio → local)',
            required: false
          }
        ]
      }
    ];
    
    console.error(`[Server - ListPrompts] Returning ${prompts.length} prompts`);
    
    return {
      prompts
    };
  });

  // Handle GetPrompt
  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const promptName = request.params.name;
    const args = request.params.arguments;
    // A prompt's arguments are a reader's words (a topic, a description): logged by length (#81).
    console.error(`[Server - GetPrompt] Request for prompt: ${logName(promptName)}, args: ${summarizeArgs(args)}`);

    if (promptName === 'skill-guidance') {
      // Determine modality: explicit arg > transport inference
      const modality = args?.modality || (isHttpTransport ? 'web' : 'local');
      const composition = composeSkillGuidance(modality, process.env.SKILL_POSTURE);
      if (composition.warning) {
        console.error(`[Server - GetPrompt] ${composition.warning}`);
      }
      console.error(`[Server - GetPrompt] Composing skill-guidance with modality: ${modality === 'web' ? 'web' : 'local'}, posture: ${composition.postureDecision}`);

      return {
        description: `Socrata query skill guidance (${modality} mode${composition.postureApplied ? ', reference-demo posture' : ''})`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: composition.text
            }
          }
        ]
      };
    }

    if (promptName === ANALYZE_PROMPT || promptName === ANALYZE_PROMPT_LEGACY_NAME) {
      const portalDomain = getDefaultDomain();
      const portal = describeConfiguredPortal();
      const topic = args?.topic || 'general open data';
      const timePeriod = args?.time_period ? ` for ${args.time_period}` : '';
      return {
        description: portalDomain ? `Analyze ${topic} from ${portalDomain}` : `Analyze ${topic} (${NO_DEFAULT_PORTAL})`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Search and analyze datasets about "${topic}"${timePeriod} on ${portal}. Use the get_data tool to discover relevant datasets and run SoQL queries.${namePortalInstruction(portalDomain)} Provide key findings with data tables and methodology.`
            }
          }
        ]
      };
    }

    if (promptName === 'find_dataset') {
      const portalDomain = getDefaultDomain();
      const description = args?.description || 'data';
      return {
        description: portalDomain
          ? `Find datasets on ${portalDomain} matching: ${description}`
          : `Find datasets matching: ${description} (${NO_DEFAULT_PORTAL})`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              // With no default portal the search tool is refused (it takes no portal), so the
              // body points at the tool that can name one.
              text: portalDomain
                ? `Help me find datasets on the open data portal this server is configured for (${portalDomain}) that match this description: "${description}". Use the search tool to find relevant datasets and provide their names, IDs, and descriptions.`
                : `Help me find datasets that match this description: "${description}". This server has ${NO_DEFAULT_PORTAL}, so the search tool is refused: use get_data with type "catalog", a "query", and the host of the portal to look in as "domain", then provide the datasets' names, IDs, and descriptions.`
            }
          }
        ]
      };
    }

    if (promptName === 'compare_neighborhoods') {
      const portalDomain = getDefaultDomain();
      const portal = describeConfiguredPortal();
      const metric = args?.metric || 'data';
      const neighborhoods = args?.neighborhoods || 'all areas the portal reports on';
      return {
        description: `Compare ${metric} across ${neighborhoods}`,
        messages: [
          {
            role: 'user' as const,
            content: {
              type: 'text' as const,
              text: `Compare ${metric} across these neighborhoods or districts: ${neighborhoods}. Use ${portal} to find relevant datasets and run comparative queries.${namePortalInstruction(portalDomain)} Present findings in a comparison table.`
            }
          }
        ]
      };
    }

    throw new Error(`Prompt not found: ${promptName}`);
  });

  // Handle ListResources
  server.setRequestHandler(ListResourcesRequestSchema, async (request) => {
    console.error('[Server - ListResources] Request received');
    
    const portalDomain = getDefaultDomain();

    const resources = [
      {
        uri: RESOURCE_URIS.portalOverview,
        name: 'Open Data Portal Overview',
        title: portalDomain ? `${portalDomain} Portal Overview` : `Portal Overview (${NO_DEFAULT_PORTAL})`,
        description: portalDomain
          ? `What the portal this server is configured for (${portalDomain}) offers, and how to explore it from here`
          : `What a Socrata open data portal offers, and how to explore one from here (this server has ${NO_DEFAULT_PORTAL})`,
        mimeType: 'text/plain'
      },
      {
        uri: RESOURCE_URIS.popularDatasets,
        name: 'Finding Popular Datasets',
        title: portalDomain ? `How to Find Popular Datasets on ${portalDomain}` : 'How to Find Popular Datasets on a Socrata Portal',
        // Was a hardcoded list of five datasets from one city, which is false on
        // any other portal and goes stale on that one. What is actually popular
        // is a property of the portal, so this resource says how to ask it.
        description: portalDomain
          ? `How to find the most-used datasets on the portal this server is configured for (${portalDomain})`
          : `How to find the most-used datasets on a portal you name (this server has ${NO_DEFAULT_PORTAL})`,
        mimeType: 'text/markdown'
      },
      {
        uri: RESOURCE_URIS.apiGuide,
        name: 'Socrata API Guide',
        title: 'Quick Guide to Socrata API',
        description: portalDomain
          ? `Quick reference for using the Socrata API against ${portalDomain}`
          : `Quick reference for using the Socrata API against a portal you name (this server has ${NO_DEFAULT_PORTAL})`,
        mimeType: 'text/markdown'
      }
    ];
    
    console.error(`[Server - ListResources] Returning ${resources.length} resources`);
    
    return {
      resources,
      nextCursor: undefined
    };
  });

  // Handle ReadResource
  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    console.error('[Server - ReadResource] Request received for URI:', request.params.uri);
    
    const portalDomain = getDefaultDomain();

    // With no default portal (server#63) each resource says so and names no portal; with one,
    // the text below is unchanged.
    const noDefaultOverview = `Open Data Portal Overview

This server has ${NO_DEFAULT_PORTAL}. It does not choose a portal on a
caller's behalf: every tool call names the portal it is about, and a call
that names none is refused.

What a Socrata portal provides:
- A catalog of datasets published by the organizations behind the portal
- Dataset metadata (columns, types, update cadence) alongside the records
- Free, key-less read access over the Socrata API
- Several response formats on the underlying API (JSON, CSV, GeoJSON)

How to explore a portal from here:
- get_data with type "catalog" — browse or filter a portal's catalog
- get_data with type "metadata" — inspect one dataset's columns
- get_data with type "query" — run a SoQL query against a dataset
- get_data with type "metrics" — usage metrics for a dataset
  Every get_data call passes the portal's host as "domain".
- fetch — retrieve a dataset's metadata, or a record, by an identifier that
  names its portal, e.g. dataset:<portal-host>:<dataset-id>
- search — runs only against a default portal, so it is refused here

Which datasets exist on a portal, how many there are, and which organizations
publish them are properties of that portal. Ask it with the catalog rather
than assuming a list.`;

    const noDefaultPopular = `# Finding the most-used datasets on a Socrata portal

This server ships no curated list of popular datasets. Which datasets are most
used is a property of each portal and it changes over time, so a list baked
into the server would go stale and would be wrong on any other portal.

This server has ${NO_DEFAULT_PORTAL}, so every call below names its portal:
pass the portal's host as \`domain\`.

Ask the portal instead:

- \`get_data\` with \`type: "catalog"\`, a \`query\` and a \`domain\` returns
  catalog entries matching a search phrase, most relevant first.
- \`get_data\` with \`type: "metrics"\`, a \`dataset_id\` and a \`domain\` returns
  that dataset's usage metrics.
- \`fetch\` retrieves one dataset by an identifier that names its portal
  (\`dataset:<portal-host>:<dataset-id>\`). \`search\` takes no portal, so it is
  refused without a default one.

A reasonable sequence: \`get_data\` with \`type: "catalog"\` for the topic, then
\`get_data\` with \`type: "metrics"\` on the candidates to compare how heavily
each is used.`;

    const apiHost = portalDomain ?? '{portal-host}';
    const apiGuideNote = portalDomain
      ? ''
      : `\nThis server has ${NO_DEFAULT_PORTAL}: use the host of the portal you are querying.\n`;

    const resourceContents: Record<string, any> = {
      [RESOURCE_URIS.portalOverview]: {
        uri: RESOURCE_URIS.portalOverview,
        name: 'Open Data Portal Overview',
        mimeType: 'text/plain',
        // The dataset count, the publishing agencies and the category list this
        // text used to assert were one city's, stated as fact. What a portal
        // holds is the portal's property; ask it rather than assert it.
        text: !portalDomain ? noDefaultOverview : `Open Data Portal Overview

This server is configured for the Socrata open data portal at ${portalDomain}.
Any tool call that does not pass an explicit "domain" argument runs against
that portal.

What a Socrata portal provides:
- A catalog of datasets published by the organizations behind the portal
- Dataset metadata (columns, types, update cadence) alongside the records
- Free, key-less read access over the Socrata API
- Several response formats on the underlying API (JSON, CSV, GeoJSON)

How to explore it from here:
- search — full-text search over the catalog; returns dataset IDs
- fetch — retrieve a dataset's metadata, or a record, by identifier
- get_data with type "catalog" — browse or filter the catalog
- get_data with type "metadata" — inspect one dataset's columns
- get_data with type "query" — run a SoQL query against a dataset
- get_data with type "metrics" — usage metrics for a dataset

Which datasets exist on ${portalDomain}, how many there are, and which
organizations publish them are properties of that portal. Ask it with search or
the catalog rather than assuming a list.`
      },
      [RESOURCE_URIS.popularDatasets]: {
        uri: RESOURCE_URIS.popularDatasets,
        name: 'Finding Popular Datasets',
        mimeType: 'text/markdown',
        // This was a hardcoded snapshot of five datasets from one city, served
        // as application/json under a title naming that city's portal. It could
        // not be made true for another portal by interpolating a domain: the
        // dataset IDs, the names and the publishing agencies were all one
        // portal's. Deriving the list live from the catalog would put a network
        // call inside resources/read and a new failure mode with it, so the
        // resource now answers the same question by pointing at the tools that
        // can actually answer it. Making it live is a follow-up, not a text fix.
        text: !portalDomain ? noDefaultPopular : `# Finding the most-used datasets on ${portalDomain}

This server ships no curated list of popular datasets. Which datasets are most
used is a property of ${portalDomain} and it changes over time, so a list baked
into the server would go stale here and would be wrong on any other portal.

Ask the portal instead:

- \`get_data\` with \`type: "catalog"\` and a \`query\` returns catalog entries
  matching a search phrase, most relevant first.
- \`get_data\` with \`type: "metrics"\` and a \`dataset_id\` returns that
  dataset's usage metrics.
- \`search\` returns dataset IDs for a full-text query; \`fetch\` retrieves one
  by identifier.

A reasonable sequence: \`search\` for the topic, then \`get_data\` with
\`type: "metrics"\` on the candidates to compare how heavily each is used.`
      },
      [RESOURCE_URIS.apiGuide]: {
        uri: RESOURCE_URIS.apiGuide,
        name: 'Socrata API Guide',
        mimeType: 'text/markdown',
        text: `# Socrata API Quick Guide

## Basic API Structure
\`\`\`
https://${apiHost}/resource/{dataset-id}.{format}
\`\`\`
${apiGuideNote}
## Common Parameters
- **$limit**: Number of results to return (default: 1000, max: 50000)
- **$offset**: Number of results to skip for pagination
- **$where**: SoQL WHERE clause for filtering
- **$select**: Choose specific columns to return
- **$order**: Sort results by field(s)
- **$q**: Full-text search query

## Example Queries

### Get first 10 records
\`\`\`
/resource/dataset-id.json?$limit=10
\`\`\`

### Filter with WHERE clause
\`\`\`
/resource/dataset-id.json?$where=status='Open' AND year=2023
\`\`\`

### Full-text search
\`\`\`
/resource/dataset-id.json?$q=restaurant
\`\`\`

### Select specific fields
\`\`\`
/resource/dataset-id.json?$select=name,address,grade&$limit=100
\`\`\`

## SoQL Functions
- **upper()**, **lower()**: Change case
- **starts_with()**, **contains()**: String matching
- **within_box()**, **within_circle()**: Geospatial queries
- **date_trunc_y()**, **date_trunc_m()**: Date truncation

## Rate Limits
- No API key required for basic access
- With API key: Higher rate limits available
- Consider using pagination for large datasets`
      }
    };
    
    const content = resourceContents[resolveResourceUri(request.params.uri)];
    if (!content) {
      throw new Error(`Resource not found: ${request.params.uri}`);
    }

    console.error('[Server - ReadResource] Returning content for:', request.params.uri);
    
    return {
      contents: [content]
    };
  });

  // Handle CallTool
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    // A tool call by its shape: the tool, the portal, the dataset, and each argument's length
    // (src/utils/log-summary.ts). Never its text: a reader's question reaches `where`, `q` and
    // `select` as words (#81).
    console.error(`[Server] CallTool: ${summarizeCall(request.params?.name, request.params?.arguments, getDefaultDomain())} client=${client}`);
    
    if (!request.params || typeof request.params !== 'object') {
      throw new Error('Invalid params: missing params object');
    }

    const toolName = request.params.name;
    const toolArgs = request.params.arguments;

  // Handle search tool
    if (toolName === 'search') {
      try {
        const parsed = searchToolZodSchema.parse(toolArgs);
        
        const result = await withCallLimit(() => handleSearchTool(parsed));
        console.error('[Tool] Search result:', summarizeResult(result));
        
        return {
          content: result.content,
          isError: false
        };
      } catch (error) {
        console.error(`[Tool] Search error: ${summarizeError(error)}`);
        if (error instanceof z.ZodError) {
          console.error(`[Server] ZodError issues: ${summarizeZodIssues(error.issues)}`);
        }
        throw error;
      }
    }
    
  // Handle fetch tool
  if (toolName === 'fetch') {
    try {
      const parsed = fetchToolZodSchema.parse(toolArgs);
      
      const result = await withCallLimit(() => handleFetchTool(parsed));
      console.error('[Tool] Fetch result:', summarizeResult(result));
      return {
        content: result.content,
        isError: false
      };
    } catch (error) {
      console.error(`[Tool] Document retrieval error: ${summarizeError(error)}`);
      if (error instanceof z.ZodError) {
        console.error(`[Server] ZodError issues: ${summarizeZodIssues(error.issues)}`);
      }
      throw error;
    }
  }
    
    // Handle original get_data tool for backward compatibility
    if (toolName === UNIFIED_SOCRATA_TOOL.name) {
      try {
        const parsed = socrataToolZodSchema.parse(toolArgs);
        
        const handler = UNIFIED_SOCRATA_TOOL.handler;
        if (typeof handler !== 'function') {
          throw new Error('Tool handler is not a function');
        }
        
        const result = await withCallLimit(() => handler(parsed));

        let responseText: string;
        if (result === null || result === undefined) {
          responseText = String(result);
        } else if (typeof result === 'string') {
          responseText = result;
        } else if (typeof result === 'number' || typeof result === 'boolean') {
          responseText = result.toString();
        } else {
          responseText = JSON.stringify(result, null, 2);
        }
        console.error('[Tool] Result:', summarizeResult(result, responseText));

        return {
          content: [{ type: 'text', text: responseText }],
          isError: false
        };
      } catch (error) {
        console.error(`[Tool] Error: ${summarizeError(error)}`);
        if (error instanceof z.ZodError) {
          console.error(`[Server] ZodError issues: ${summarizeZodIssues(error.issues)}`);
        }
        throw error;
      }
    } else {
      throw new Error(`Method not found: ${toolName}`);
    }
  });

  console.error('[Server] Server instance created and request handlers registered.');
  return server;
}

type SessionEntry = { transport: OpenAICompatibleTransport, server: Server, cleanup: () => Promise<void> };

// Open sessions by id, bounded per caller and overall and expired when idle (#110,
// src/utils/session-bounds.ts). A session being opened is held under a key of its own.
const sessions = new SessionStore<SessionEntry>();

// The per-caller request rate (#110, src/utils/caller-limits.ts); applies when CALLER_LIMITS=on.
const limiter = new CallerLimiter();

/** The JSON-RPC ids of a request body, for an error answered before the SDK sees it. */
function requestIdOf(messages: unknown[]): string | number | null {
  const first = messages.find((m) => m && typeof m === 'object' && 'id' in (m as object)) as { id?: unknown } | undefined;
  return typeof first?.id === 'string' || typeof first?.id === 'number' ? first.id : null;
}

/** A request body's JSON-RPC messages; none when it is not JSON. */
function messagesOf(body: unknown): unknown[] {
  if (typeof body !== 'string' || body === '') return [];
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/** A request body's method, for the log: `unknown` for a body that names none, or is not JSON (#89). */
function methodOf(body: unknown): string {
  const method = (messagesOf(body)[0] as { method?: unknown } | null | undefined)?.method;
  return typeof method === 'string' ? method : 'unknown';
}

/**
 * Start the HTTP transport on `port` (default: `PORT`, else 8000, as before) and return the
 * listening server. Exported so a test can drive the real Express handler on a port of its own
 * choosing (src/__tests__/request-log-shape.test.ts); the entry point below calls it with none.
 */
export async function startApp(port: number = Number(process.env.PORT) || 8000): Promise<import('node:http').Server> {
  try {
    const app = express();
    
    console.error(
      '[Environment] DATA_PORTAL_URL:',
      getDefaultDomain()
        ? process.env.DATA_PORTAL_URL
        : `unset (${NO_DEFAULT_PORTAL}; a tool call that names no portal is refused)`
    );
    
    // IMPORTANT: NO express.json() before /mcp route!
    
    // Cross-origin policy (#110): any origin may call, without credentials. The server takes no
    // cookies and no authentication, so a browser has nothing to send; the headers a browser
    // client reads are exposed. Published in HOSTED.md.
    app.use(cors({
      origin: '*',
      credentials: false,
      exposedHeaders: ['mcp-session-id', 'mcp-protocol-version', 'retry-after']
    }));

    const mcpPath = '/mcp';
    
    // Accept-header shim for OpenAI connector - CRITICAL!
    app.use(mcpPath, (req, _res, next) => {
      const h = req.headers.accept ?? '';
      if (!h.includes('text/event-stream')) {
        req.headers.accept = h ? `${h}, text/event-stream` : 'text/event-stream';
      }
      next();
    });

    // Body parser for /mcp route - parse all content types as text to avoid stream consumption issues
    app.use(mcpPath, express.text({ type: '*/*' }));

    // The per-caller request rate (#110). Off unless CALLER_LIMITS=on; a request carrying the
    // trusted client's key is outside it. POST and DELETE hold an in-flight place until their
    // response ends; a GET event stream does not, and is bounded by the session limits instead.
    // The caller's address is used here and in the session store, and never logged.
    app.use(mcpPath, (req, res, next) => {
      const settings = limitSettings();
      if (!settings.enabled || req.method === 'OPTIONS' || isTrustedClient(req.headers)) return next();
      const messages = messagesOf(req.body);
      const work = {
        requests: Math.max(1, messages.length),
        toolCalls: messages.filter((m) => (m as { method?: unknown })?.method === 'tools/call').length,
        countInFlight: req.method === 'POST' || req.method === 'DELETE'
      };
      const admitted = limiter.admit(callerAddress(req), work, settings);
      if (admitted.refusal) {
        const { limit, retryAfterSeconds, message } = admitted.refusal;
        console.error(`[Limits] refused limit=${limit} retry_after=${retryAfterSeconds}`);
        res.setHeader('Retry-After', String(retryAfterSeconds));
        res.status(429).json({ jsonrpc: '2.0', error: { code: -32000, message, data: { limit, retryAfterSeconds } }, id: requestIdOf(messages) });
        return;
      }
      res.once('finish', admitted.release);
      res.once('close', admitted.release);
      next();
    });

    // Health check
    app.get('/healthz', (_req, res) => {
      console.error('[Health] /healthz hit');
      res.sendStatus(200);
    });

    // Root endpoint
    app.get('/', (_req, res) => {
      res.type('text/plain').send(`Socrata MCP Server running. MCP endpoint: /mcp. Use, limits and logging: ${STATEMENT_URL}\n`);
    });
    
    // Debug endpoint to test server
    app.get('/debug', async (_req, res) => {
      console.error('[Debug] Testing server state...');
      // Counts only (#110): a session id is all that ties a request to a session.
      res.json({ server: 'running', activeSessions: sessions.count() });
    });

    // --- Honest no-auth signal (#47; #44's dead "Authenticate" button) ---
    // This server requires no authentication. MCP (2025-03-26 through
    // 2025-11-25) has no positive "no auth required" advertisement; the spec's
    // signal is absence: a server that never returns 401 and serves no
    // RFC 9728 protected-resource metadata is unauthenticated. The SDK client
    // enters its OAuth flow only on HTTP 401 (1.30.0 client/streamableHttp.js
    // handles `response.status === 401`; client/auth.js drives discovery),
    // and this server never sends one. The dead "Authenticate" button issue
    // #44 records is client-side recovery UX after a failed connect - no
    // server response can suppress it at the v1 SDK level; the protocol-
    // ceiling bump removes the failure that triggered it.
    //
    // What can be made honest server-side: clients probing the OAuth
    // discovery surface used to receive Express's HTML "Cannot GET/POST"
    // pages ("Invalid OAuth error response ... <pre>Cannot POST /register</pre>"
    // in #44's log). Answer those probes precisely instead: 404 - the correct
    // "not a protected resource" signal - with an RFC 6749-shaped JSON error
    // body stating that no auth exists here. Paths cover the 1.30.0 client's
    // discovery ladder incl. its path-inserted/appended variants (RFC 9728
    // protected-resource metadata, RFC 8414 authorization-server metadata,
    // OIDC discovery, RFC 7591 dynamic client registration).
    const noAuthProbePaths = [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration',
      '/mcp/.well-known', // OIDC Discovery 1.0 style: appended after the resource path
      '/register'
    ];
    for (const probePath of noAuthProbePaths) {
      app.use(probePath, (_req, res) => {
        res.status(404).json({
          error: 'invalid_request',
          error_description:
            'This MCP server does not require authentication. There is no OAuth authorization server, protected-resource metadata, or client registration endpoint; connect without credentials.'
        });
      });
    }

    // Remove old global transport creation - we'll create per-session instead
    // Helper function to create and setup a new transport/server pair
    // `ticket.key` is the key the new session is held under in `sessions`: a reservation's key
    // until the SDK assigns the session id, then the id.
    async function createTransportAndServer(ticket: { key?: string }) {
      console.error('[MCP] Creating new transport/server pair for initialization');
      
      const transport = new OpenAICompatibleTransport({
        sessionIdGenerator: () => {
          const newSessionId = crypto.randomBytes(16).toString('hex');
          console.error('[Transport] sessionIdGenerator called! Generated:', newSessionId);
          return newSessionId;
        },
        // Pass callbacks in constructor options
        onsessioninitialized: (initializedSessionId: string) => {
          console.error('[Transport] onsessioninitialized fired! Session:', initializedSessionId);
          if (ticket.key) sessions.promote(ticket.key, initializedSessionId);
          ticket.key = initializedSessionId;
        },
        onsessionclosed: (closedSessionId: string) => {
          console.error('[Transport] onsessionclosed fired! Session:', closedSessionId);
          sessions.close(closedSessionId).catch(err => console.error(`[Transport] Error during cleanup: ${summarizeError(err)}`));
        }
      });
      
      // Setup transport event handlers
      transport.onmessage = (message: any, extra?: any) => {
        console.error(`[Transport] onmessage fired! ${summarizeMessage(message)}`);
        if (extra) {
          console.error(`[Transport] onmessage extra keys: ${Object.keys(extra).join(',') || 'none'}`);
        }
      };

      transport.onerror = (error: any) => {
        console.error(`[Transport] onerror fired! Error: ${summarizeError(error)}`);
      };

      transport.onclose = () => {
        console.error('[Transport] onclose fired!');
      };
      
      // Wrap handleRequest to see what's happening
      const originalHandleRequest = transport.handleRequest.bind(transport);
      transport.handleRequest = async (req: any, res: any) => {
        console.error('[Transport.handleRequest] Called');
        console.error('[Transport.handleRequest] Method:', req.method);
        console.error('[Transport.handleRequest] URL:', req.url);
        console.error('[Transport.handleRequest] Session ID:', (transport as any).sessionId);
        console.error('[Transport.handleRequest] Transport internal state:', {
          hasServer: !!(transport as any)._server,
          hasSession: !!(transport as any)._session,
          serverInfo: (transport as any)._server ? {
            name: (transport as any)._server.name,
            connected: true
          } : null
        });
        
        try {
          // The SDK's handleRequest actually accepts a third parameter for parsed body
          const body = (req as any).body;
          const result = await (originalHandleRequest as any)(req, res, body);
          console.error('[Transport.handleRequest] Completed, result:', result);
          return result;
        } catch (error) {
          console.error(`[Transport.handleRequest] Error: ${summarizeError(error)}`);
          throw error;
        }
      };
      
      // Create server (passing transport so initialize handler can access session ID)
      const server = await createServer(transport);
      
      // Connect server to transport
      console.error('[MCP] Connecting server to transport...');
      await server.connect(transport);
      console.error('[MCP] Server connected');
      
      // Create cleanup function
      const cleanup = async () => {
        console.error('[Cleanup] Cleaning up transport and server');
        try {
          if ('close' in server && typeof (server as any).close === 'function') {
            await (server as any).close();
          }
          await transport.close();
        } catch (error) {
          console.error('[Cleanup] Error during cleanup:', error);
        }
      };
      
      return { transport, server, cleanup };
    }

    // Track response timestamps by session for timing analysis
    const lastResponseTimestamps: Map<string, { method: string, timestamp: number }> = new Map();
    
    // MCP endpoint
    app.all(mcpPath, async (req, res) => {
      // Track request timing
      const requestStartTime = Date.now();
      const sessionId = req.headers['mcp-session-id'] as string;
      
      // Log timing between requests
      if (sessionId && lastResponseTimestamps.has(sessionId)) {
        const lastResponse = lastResponseTimestamps.get(sessionId)!;
        const timeSinceLastResponse = requestStartTime - lastResponse.timestamp;
        console.error(`[Express] Time since last ${lastResponse.method} response: ${timeSinceLastResponse}ms`);
        
        // Special logging for DELETE after tools/list
        if (req.method === 'DELETE' && lastResponse.method === 'tools/list') {
          console.error(`[Express] ⚠️  DELETE request received ${timeSinceLastResponse}ms after tools/list response`);
        }
      }
      
      console.error(`[Express] ${req.method} ${req.url}`);
      console.error('[Express] Request timestamp:', new Date().toISOString());
      console.error('[Express] Headers:', {
        'accept': req.headers.accept,
        'content-type': req.headers['content-type'],
        'mcp-session-id': req.headers['mcp-session-id'],
        'mcp-protocol-version': req.headers['mcp-protocol-version'],
        'x-session-id': req.headers['x-session-id'],
        'user-agent': req.headers['user-agent']
      });
      
      // Log all MCP-related headers
      const mcpHeaders = Object.entries(req.headers)
        .filter(([key]) => key.toLowerCase().startsWith('mcp-'))
        .reduce((acc, [key, value]) => ({ ...acc, [key]: value }), {});
      if (Object.keys(mcpHeaders).length > 0) {
        console.error('[Express] All MCP headers:', mcpHeaders);
      }
      
      // Track current request body for response interceptors
      let currentRequestBody: any = null;
      let protocolVersion: string | undefined = undefined;
      
      // For POST requests, log the body's method, id and size, never its text (#81)
      if (req.method === 'POST' && req.body) {
        console.error(`[Express] Request body: ${summarizeMessage(req.body)}`);
        currentRequestBody = req.body;
        
        // Check if this is an initialize request without a session ID
        try {
          const parsed = JSON.parse(req.body);
          if (parsed.method === 'initialize') {
            protocolVersion = parsed.params?.protocolVersion;
            console.error('[Express] Initialize request detected:');
            console.error('  - Protocol version:', protocolVersion);
            console.error('  - Has session ID:', !!req.headers['mcp-session-id']);
            console.error('  - Client:', logClient(parsed.params?.clientInfo?.name, parsed.params?.clientInfo?.version));
            if (!req.headers['mcp-session-id']) {
              console.error('[Express] Initialize request without session ID detected - this is expected for first request');
            }
          }
        } catch (e) {
          // Ignore parse errors
        }
      }
      
      // Determine which transport to use
      let transportEntry: SessionEntry | undefined;
      let existingSessionId = req.headers['mcp-session-id'] as string | undefined;
      // The new session's key in `sessions`, for an initialize request (see createTransportAndServer).
      const ticket: { key?: string } = {};
      let endRequest: () => void = () => {};
      
      // Check if this is an initialization request
      let isInitializeRequest = false;
      if (req.method === 'POST' && currentRequestBody) {
        try {
          const parsed = JSON.parse(currentRequestBody);
          isInitializeRequest = parsed.method === 'initialize';
        } catch (e) {
          // Ignore parse errors
        }
      }
      
      if (existingSessionId) {
        transportEntry = sessions.get(existingSessionId, sessionSettings());
        if (!transportEntry) {
          // Unknown, closed or expired (#110). The MCP spec's answer is 404, on which a client
          // starts a new session with initialize.
          console.error('[Express] Session not found (closed or expired)');
          res.status(404).json({
            jsonrpc: '2.0',
            error: { code: -32001, message: 'Session not found: it was closed or expired. Start a new session with initialize.' },
            id: requestIdOf(messagesOf(currentRequestBody))
          });
          return;
        }
        console.error('[Express] Using existing transport for session:', existingSessionId);
        endRequest = sessions.begin(existingSessionId);
      } else if (isInitializeRequest) {
        // Create new transport for initialization request, admitted under the session bounds (#110)
        console.error('[Express] Creating new transport for initialization request');
        const entry = await createTransportAndServer(ticket);
        // The per-caller cap needs a caller's own address, which the deployment supplies with the
        // limits switch (CLIENT_ADDRESS_HEADER); before it, every caller behind a proxy would share
        // one. So it applies with CALLER_LIMITS=on; the overall cap and idle expiry always do.
        const bounds = sessionSettings();
        if (!limitSettings().enabled) bounds.perCaller = Number.POSITIVE_INFINITY;
        const reserved = sessions.reserve(callerAddress(req), isTrustedClient(req.headers), entry, entry.cleanup, bounds);
        if ('refusal' in reserved) {
          await entry.cleanup();
          const { status, retryAfterSeconds, message } = reserved.refusal;
          console.error(`[Express] Session refused status=${status} retry_after=${retryAfterSeconds}`);
          res.setHeader('Retry-After', String(retryAfterSeconds));
          res.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: requestIdOf(messagesOf(currentRequestBody)) });
          return;
        }
        ticket.key = reserved.key;
        endRequest = sessions.begin(reserved.key);
        transportEntry = entry;
      } else {
        // No valid session and not an initialization request
        console.error('[Express] No valid session ID and not an initialization request');
        res.status(400).json({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: No valid session ID provided',
          },
          id: null
        });
        return;
      }
      
      if (!transportEntry) {
        console.error('[Express] Failed to get or create transport!');
        res.status(503).send('Service Unavailable');
        return;
      }
      
      const transport = transportEntry.transport;
      res.once('finish', endRequest);
      res.once('close', endRequest);
      
      // Log response events
      const originalEnd = res.end;
      const originalWrite = res.write;
      const originalSetHeader = res.setHeader;
      const originalJson = res.json;
      
      // Helper function to ensure proper SSE formatting
      const formatSSEMessage = (data: string): string => {
        // Ensure proper SSE format with double newline at the end
        if (!data.endsWith('\n\n')) {
          if (!data.endsWith('\n')) {
            return data + '\n\n';
          }
          return data + '\n';
        }
        return data;
      };
      
      // Track if we're writing an initialize response
      let isInitializeResponse = false;
      
      res.setHeader = function(name: string, value: any) {
        console.error(`[Express] Response.setHeader: ${name} = ${value}`);
        
        // If setting up SSE, add keep-alive
        if (name.toLowerCase() === 'content-type' && value === 'text/event-stream') {
          console.error('[Express] SSE stream detected, setting up keep-alive');
          
          // Send a comment every 30 seconds to keep the connection alive
          const keepAliveInterval = setInterval(() => {
            try {
              res.write(': keep-alive\n\n');
              console.error('[Express] Sent SSE keep-alive comment');
            } catch (err) {
              console.error('[Express] Failed to send keep-alive:', err);
              clearInterval(keepAliveInterval);
            }
          }, 30000);
          
          // Clean up interval when response ends
          const cleanup = () => {
            if (keepAliveInterval) {
              clearInterval(keepAliveInterval);
              console.error('[Express] Cleaned up SSE keep-alive interval');
            }
          };
          
          res.on('close', cleanup);
          res.on('finish', cleanup);
          res.on('error', cleanup);
        }
        
        return originalSetHeader.call(this, name, value);
      };
      
      res.json = function(data: any) {
        console.error(`[Express] Response.json: ${summarizeMessage(data)}`);
        
        // If this is an initialize response, ensure we're sending the session ID
        if (data && data.result && !data.error) {
          const sessionId = res.getHeader('mcp-session-id');
          if (sessionId) {
            console.error('[Express] Initialize response includes session ID in header:', sessionId);
          }
        }
        
        return originalJson.call(this, data);
      };
      
      res.write = function(chunk: any, encoding?: any, callback?: any) {
        console.error('[Express] Response.write called, data length:', chunk ? chunk.length : 0);
        
        // Enhanced logging with response metadata
        console.error('[Express] Response metadata:', {
          timestamp: new Date().toISOString(),
          sessionId: res.getHeader('mcp-session-id'),
          contentType: res.getHeader('Content-Type'),
          method: methodOf(currentRequestBody)
        });
        
        if (chunk) {
          const chunkStr = chunk.toString();
          
          // The data itself is not logged: a result carries a portal's records, and an error
          // quotes the query back (#77, #81). Its length is logged above, its shape below.
          
          // Parse SSE data for structured logging
          if (chunkStr.includes('event:') && chunkStr.includes('data:')) {
            try {
              const dataMatch = chunkStr.match(/data:\s*(.+?)(?:\n\n|$)/s);
              if (dataMatch) {
                const jsonData = JSON.parse(dataMatch[1]);
                console.error(`[Express] SSE JSON payload: ${summarizeMessage(jsonData)}`);
                
                // Log specific information based on response type
                if (jsonData.result && jsonData.result.tools) {
                  console.error('[Express] Tools count:', jsonData.result.tools.length);
                  jsonData.result.tools.forEach((tool: any, index: number) => {
                    console.error(`[Express] Tool[${index}]:`, {
                      name: tool.name,
                      hasInputSchema: !!tool.inputSchema,
                      hasRequired: !!(tool.inputSchema && tool.inputSchema.required),
                      requiredCount: tool.inputSchema?.required?.length || 0
                    });
                  });
                }
              }
            } catch (e) {
              console.error(`[Express] Failed to parse SSE JSON: ${summarizeError(e)}`);
            }
          }
          
          // Detect initialize response
          if (currentRequestBody) {
            try {
              const parsed = JSON.parse(currentRequestBody);
              if (parsed.method === 'initialize' && chunkStr.includes('"result":') && chunkStr.includes('"protocolVersion":')) {
                isInitializeResponse = true;
                console.error('[Express] Detected initialize response');
              }
            } catch (e) {
              // Ignore parse errors
            }
          }
        }
        
        // For SSE responses, ensure proper formatting
        if (res.getHeader('Content-Type') === 'text/event-stream' && typeof chunk === 'string') {
          chunk = formatSSEMessage(chunk);
        }
        
        if (typeof encoding === 'function') {
          callback = encoding;
          encoding = undefined;
        }
        
        // Call original write and ensure data is flushed for SSE
        const result = originalWrite.call(this, chunk, encoding, callback);
        
        // Force flush for SSE to ensure Claude receives data immediately
        if (res.getHeader('Content-Type') === 'text/event-stream' && (res as any).flush) {
          (res as any).flush();
        }
        
        return result;
      };
      
      res.end = function(chunk?: any, encoding?: any, callback?: any) {
        console.error('[Express] Response.end called');
        if (chunk) {
          const size =
            typeof chunk === 'string' ? `bytes=${Buffer.byteLength(chunk)}` : chunk instanceof Uint8Array ? `bytes=${chunk.byteLength}` : 'non-string data';
          console.error(`[Express] Response.end data: ${size}`);
        }
        
        // Removed extra roots.listChanged event - not part of MCP spec and causes issues with OpenAI
        
        if (typeof chunk === 'function') {
          callback = chunk;
          chunk = undefined;
          encoding = undefined;
        } else if (typeof encoding === 'function') {
          callback = encoding;
          encoding = undefined;
        }
        
        // For SSE responses, add a small delay to ensure all data is transmitted
        if (res.getHeader('Content-Type') === 'text/event-stream') {
          // Flush any pending data first
          if ((res as any).flush) {
            (res as any).flush();
          }
          
          // Add a small delay before ending the response
          setTimeout(() => {
            originalEnd.call(this, chunk, encoding, callback);
          }, 10); // 10ms delay
          
          return this; // Return the response object for chaining
        }
        
        return originalEnd.call(this, chunk, encoding, callback);
      };
      
      try {
        console.error('[Express] Calling transport.handleRequest...');
        await transport.handleRequest(req, res);
        console.error('[Express] transport.handleRequest returned');
        console.error('[Express] Response headersSent:', res.headersSent);
        console.error('[Express] Response finished:', res.finished);
        
        // An initialize that did not open a session leaves only its reservation: close it.
        if (ticket.key?.startsWith('pending:')) {
          await sessions.close(ticket.key);
        }
        
        // Log request completion timing and track for timing analysis
        const requestDuration = Date.now() - requestStartTime;
        console.error('[Express] Request completed in', requestDuration, 'ms');
        
        // Track response timestamp for timing analysis
        const currentSessionId = existingSessionId || (transport as any).sessionId;
        if (currentSessionId && currentRequestBody) {
          try {
            const parsed = typeof currentRequestBody === 'string' ? JSON.parse(currentRequestBody) : currentRequestBody;
            if (parsed.method) {
              lastResponseTimestamps.set(currentSessionId, {
                method: parsed.method,
                timestamp: Date.now()
              });
              console.error(`[Express] Recorded response timestamp for ${parsed.method}`);
            }
          } catch (e) {
            // Ignore parse errors
          }
        }
      } catch (error) {
        console.error(`[Express] Error handling request: ${summarizeError(error)}`);
        if (ticket.key?.startsWith('pending:')) {
          await sessions.close(ticket.key);
        }
        if (!res.headersSent) {
          res.status(500).json({ error: 'Internal server error' });
        }
        
        // Log error timing
        const requestDuration = Date.now() - requestStartTime;
        console.error('[Express] Request failed after', requestDuration, 'ms');
      }
    });

    // Start server
    const httpServer = app.listen(port, '0.0.0.0', () => {
      console.error(`🚀 Server running on port ${port}`);
      console.error(`   Health: http://localhost:${port}/healthz`);
      console.error(`   MCP: http://localhost:${port}/mcp`);
      console.error(`   Debug: http://localhost:${port}/debug`);
      console.error('[Startup] Active sessions:', sessions.count());
    });

    // Close idle sessions every minute, so memory is returned without waiting for a request, and
    // drop the timing records of sessions that are gone (#110).
    const idleSweep = setInterval(() => {
      sessions.sweep(sessionSettings());
      for (const id of lastResponseTimestamps.keys()) {
        if (!sessions.has(id)) lastResponseTimestamps.delete(id);
      }
    }, 60_000);
    idleSweep.unref();
    httpServer.on('close', () => clearInterval(idleSweep));

    // Graceful shutdown
    const gracefulShutdown = async (signal: string) => {
      console.error(`${signal} signal received: closing resources.`);
      
      // Close all active transports
      console.error(`Closing ${sessions.count()} active sessions...`);
      for (const key of sessions.keys()) {
        await sessions.close(key).catch((e: any) => console.error(`Error closing a session: ${summarizeError(e)}`));
      }
      
      httpServer.close(() => {
        console.error('HTTP server closed.');
        process.exit(0);
      });
    };
    
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));

    return httpServer;
  } catch (error) {
    console.error('[Fatal] Error during startup:', error);
    
    // Clean up any sessions that were opened
    for (const key of sessions.keys()) {
      await sessions.close(key).catch((e: any) => console.error(`Error closing a session during fatal error: ${summarizeError(e)}`));
    }
    
    process.exit(1);
  }
}

/**
 * True unless this module is being imported by some other entry point.
 *
 * `createServer` is exported for tests, and importing this module used to boot
 * a transport as a side effect. The check is deliberately biased towards
 * starting: it returns true whenever the answer cannot be established (no
 * `argv[1]`, an unresolvable path), so `npm run start`, the `--stdio` bin entry
 * and the Render start command keep the behaviour they had. `realpathSync` on
 * both sides is what makes the npx/`node_modules/.bin` symlink resolve to the
 * same file as `import.meta.url`.
 */
function isProcessEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return true;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true;
  }
}

if (isProcessEntrypoint()) {
  // Check for --stdio flag to determine transport mode
  if (process.argv.includes('--stdio')) {
    // Stdio mode for Claude Code / Cursor
    (async () => {
      try {
        console.error('[Startup] Starting in stdio mode...');
        const transport = new StdioServerTransport();
        const server = await createServer();
        await server.connect(transport);
        console.error('[Startup] Server connected to stdio transport');
      } catch (error) {
        console.error('[Fatal] Error starting stdio server:', error);
        process.exit(1);
      }
    })();
  } else {
    // HTTP mode for hosted deployments (the reference deployment runs on Render)
    startApp().catch(console.error);
  }
}
