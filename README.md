# Socrata MCP Server

A [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server that connects AI tools to open data on any [Socrata](https://www.tylertech.com/products/socrata)-powered portal — including NYC, Chicago, San Francisco, and hundreds of other cities.

> **Formerly known as opengov-mcp-server.** Renamed to avoid confusion with OpenGov Inc.

## What it does

This server gives AI assistants (Claude, Copilot, Cursor, Codex) direct access to public datasets via Socrata's open data API. Instead of the AI guessing at data, it can query real civic data in real time.

**Example queries an AI can answer with this server:**
- "What are the top 311 complaint types in Brooklyn this month?"
- "Show me restaurant inspection trends in Manhattan"
- "Compare crime data across Chicago neighborhoods"

## Quick start

**Requires Node.js 22 or newer** (see [`.node-version`](.node-version)). The MCP SDK's HTTP transport relies on the global `crypto`, which Node 18 and earlier don't expose without a flag — on those versions every request fails at runtime rather than at install time.

### Use with npx (no install needed)

```bash
npx socrata-mcp-server --stdio
```

### Claude Desktop configuration

Add this to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json` on macOS):

```json
{
  "mcpServers": {
    "socrata": {
      "command": "npx",
      "args": ["-y", "socrata-mcp-server", "--stdio"],
      "env": {
        "DATA_PORTAL_URL": "https://data.cityofnewyork.us"
      }
    }
  }
}
```

`DATA_PORTAL_URL` is optional; see [Environment variables](#environment-variables) for what leaving it unset means.

### Development

```bash
git clone https://github.com/npstorey/socrata-mcp-server.git
cd socrata-mcp-server
npm install
npm run build
npm run dev   # Starts on http://localhost:10000 (with PORT=10000 from .env)
```

### Environment variables

```bash
# .env
PORT=10000                                     # Project convention (local dev + Render). The code falls back to 8000 if PORT is unset.
DATA_PORTAL_URL=https://data.cityofnewyork.us  # Optional. The default portal for a call that names none. Unset: no default (below).
SOCRATA_APP_TOKEN=                             # Optional Socrata app token, sent as X-App-Token for a higher rate limit, to the default portal and the portals named below.
SOCRATA_APP_TOKEN_PORTALS=                     # Optional. More portals that receive the app token: exact hostnames, comma-separated. Any other portal is called without it, at the lower anonymous rate (below).
SOCRATA_MIN_REQUEST_INTERVAL_MS=               # Optional. Least ms between requests to one portal host. Unset or 0: no gap (below).
SKILL_POSTURE=                                 # Optional skill-guidance posture. Unset: generic web overlay only. `reference-demo`: appends the demo-posture overlay (demo limits + CTA) for web modality. See https://github.com/npstorey/civic-ai-tools/blob/main/docs/skills/README.md for the composition model.
```

**`DATA_PORTAL_URL` is optional, and absent means absent.** Set, it is the portal a tool call uses when the call names none. Unset, the server has no default portal and does not choose one on a caller's behalf: a call that names no portal — `get_data` without `domain`, `fetch` by a bare dataset id, or `search` (which takes no portal argument) — is refused, per call, with a JSON-RPC error (code `-32602`) that says how to name one. Calls that name their portal (`domain` on `get_data`; `dataset:<portal-host>:<dataset-id>` or a dataset URL on `fetch`) work either way. The tool, prompt and resource text names the configured portal, or states that none is configured. A server fronting several portals can leave it unset; the server does not start with a portal of its own.

An instance of the [civic-ai-tools website](https://github.com/npstorey/civic-ai-tools-website) that fronts a single portal sets this server's `DATA_PORTAL_URL` and the app's `SITE_DEFAULT_PORTAL` to the same portal.

<a id="without-an-app-token"></a>**The app token is optional.** Portals refuse a data query on their current API (`/api/v3`) without one, so a portal that receives no token is asked through its older API (`/resource/<id>.json`), which answers the same SoQL. Four things differ there: the portal applies its lower anonymous rate, so a busy server sees more 429s; `SELECT *` leaves out the system fields (`:id`, `:updated_at`), which a query can still select by name; `UNION`, `INTERSECT` and `MINUS` are refused; and the statement travels in the address, so a very long one gets the portal's 414 (measured at 45 KB; 13 KB was answered).

## Available tools

| Tool | Description |
|------|-------------|
| `get_data` | Unified data access: catalog search, metadata lookup, SoQL queries, and dataset metrics |
| `search` | Search for datasets or records, returns ID/score pairs |
| `fetch` | Retrieve full dataset metadata or records by ID |

### Skill guidance

The server also serves composed skill guidance to clients via the MCP `prompts/get` endpoint (`skill-guidance` prompt). **`src/skills/*.ts` are generated, not authored here** — the source of truth is [`civic-ai-tools/docs/skills/`](https://github.com/npstorey/civic-ai-tools/tree/main/docs/skills), and that repo's CI byte-compares the two. Guidance changes start with a PR to that repo.

## Supported portals

Works with any Socrata-powered open data portal. Some popular ones:

| City | Portal |
|------|--------|
| New York City | `data.cityofnewyork.us` |
| Chicago | `data.cityofchicago.org` |
| San Francisco | `data.sf.gov` |
| Seattle | `data.seattle.gov` |
| Los Angeles | `data.lacity.org` |

## Transport

- **stdio** — For local use with Claude Code, Cursor, and VS Code Copilot
- **HTTP (Streamable HTTP)** — For web applications. Endpoint: `POST /mcp`

The deployed instance at `https://socrata-mcp.civicaitools.org/mcp` powers [civicaitools.org](https://civicaitools.org). Its use, limits and logging are stated in [HOSTED.md](HOSTED.md). (Its Render-issued hostname is `opengov-mcp-server.onrender.com` — the service keeps its pre-rename name, as [`render.yaml`](render.yaml) notes.)

That endpoint is watched by a scheduled [deployed-endpoint smoke](.github/workflows/deployed-endpoint-smoke.yml): a daily MCP handshake at the current protocol revision, run against the live service. It exists because the two outages this server has had — a protocol-ceiling skew ([#44](https://github.com/npstorey/socrata-mcp-server/issues/44)) and a Node-runtime floor ([#47](https://github.com/npstorey/socrata-mcp-server/issues/47)) — were both host-side drift with no commit behind them, invisible to the unit suite by construction. Run it yourself with `npm run smoke:deployed`, or against another instance with `SMOKE_MCP_URL=https://your-host/mcp npm run smoke:deployed`. No credentials needed; this server requires no authentication.

To run your own hosted instance, [`render.yaml`](render.yaml) mirrors the deployed instance's Render configuration and can be used as a Render Blueprint; any host that can run `npm run build && npm start` on Node 22+ with `PORT` set will do. If you fork from `render.yaml`, you **must** change its `name:` and `domains:` values — they belong to the reference deployment. The optional `SKILL_POSTURE` env var (see [Environment variables](#environment-variables)) controls whether the reference-demo posture overlay is appended to the web skill guidance; leave it unset for a generic deployment. To run it as a container instead, see [Run in a container](#run-in-a-container).

## Run in a container

The [`Dockerfile`](Dockerfile) builds the HTTP transport as an image: a multi-stage build (`npm ci`, then the same `clean` and `build:tsc` steps CI runs), a runtime stage with production dependencies only, running as the image's non-root `node` user with `NODE_ENV=production`. It serves `/mcp` and `/healthz` on `PORT` (8000 unless set).

```bash
docker build -t socrata-mcp-server .
docker run --rm -p 8000:8000 -e DATA_PORTAL_URL=https://data.cityofnewyork.us socrata-mcp-server
curl -fsS http://127.0.0.1:8000/healthz
```

The base image is a build argument, `NODE_IMAGE` (default `node:22-bookworm-slim`), so a deployment pipeline can substitute its own Node 22 image: `docker build --build-arg NODE_IMAGE=<your-image> .`. Nothing enters the image at build time but the source and the lockfile ([`.dockerignore`](.dockerignore) keeps `.env*`, `node_modules`, `dist`, `.git` and tests out of the build context); every setting below is read at run time from the container's environment.

**Behind a registry mirror.** A build downloads from two places, and a build argument names each one, so a build host that reaches neither Docker Hub nor the public npm registry can pull through a registry mirror without editing the Dockerfile:

| Build argument | Default | What it names |
| --- | --- | --- |
| `NODE_IMAGE` | `node:22-bookworm-slim` | The base image of every stage. |
| `NPM_CONFIG_REGISTRY` | Unset: npm's default registry | The npm registry both `npm ci` runs download from, including the lockfile's `resolved` URLs, which name the public registry. |

```bash
docker build \
  --build-arg NODE_IMAGE=registry.example.internal/library/node:22-bookworm-slim \
  --build-arg NPM_CONFIG_REGISTRY=https://registry.example.internal/npm/ \
  -t socrata-mcp-server .
```

With both set, the build pulls nothing from Docker Hub and downloads nothing from the public npm registry.

- **No frontend image.** The Dockerfile has no `# syntax=` line, so the builder's built-in frontend parses it and no frontend image is pulled. On a host that already holds the base tag, that frontend builds from the stored copy rather than asking the registry again; `--pull` resolves the tag again.
- **The registry.** `NPM_CONFIG_REGISTRY` is npm's own setting. Unset or empty, npm uses its default registry, as a build that passes nothing always has. Set, npm sends every package download there, and its update check and audit request too. The mirror must serve the npm registry API and every version in `package-lock.json`. An `https://` mirror whose certificate the base image does not trust (a private certificate authority) would need that certificate in the build, which is not covered.
- **An address, never a credential.** A build argument is recorded: the value appears in the layer history of the build stages that declare it and in the builder's build record (`docker buildx history inspect`). A mirror that requires authentication is out of scope; a build secret is the shape that support would take.

CI builds with no build argument, so the defaults stay the tested reference. [`src/__tests__/build-behind-mirror.test.ts`](src/__tests__/build-behind-mirror.test.ts) fails when the Dockerfile gains a `syntax` line, an image no build argument names, or an npm download the registry argument does not reach, or when the lockfile resolves a package outside the public registry.

**Settings.** All optional.

| Variable | What it does |
| --- | --- |
| `PORT` | The port the HTTP transport listens on. Default 8000, which is the port the image exposes. |
| `DATA_PORTAL_URL` | The default portal for a call that names none, e.g. `https://data.cityofnewyork.us`. Unset: no default, and such a call is refused per call (see [Environment variables](#environment-variables)). An instance behind a single-portal deployment of the [civic-ai-tools website](https://github.com/npstorey/civic-ai-tools-website) sets this to the same portal as the app's `SITE_DEFAULT_PORTAL`. |
| `SOCRATA_APP_TOKEN` | Sent as `X-App-Token` for the portal's higher rate limit, to the default portal (`DATA_PORTAL_URL`) and the portals in `SOCRATA_APP_TOKEN_PORTALS`. Any other portal is called without it and applies its lower anonymous rate; see [Without an app token](#without-an-app-token). The row count of `type=metrics` is always asked without it. |
| `SOCRATA_APP_TOKEN_PORTALS` | The operator chooses which portals receive the token: exact hostnames, separated by commas, e.g. `data.cityofchicago.org,data.seattle.gov`. Capitals and spaces around a name do not matter; there are no wildcards, and a name does not cover the names under it. The token goes only over `https` on the default port, and a redirect is decided again by the host it goes to. Unset: only the default portal receives it, and with no default portal, none does. |
| `SOCRATA_MIN_REQUEST_INTERVAL_MS` | Optional. The least time, in ms, this server leaves between the requests it sends to one portal host, shared by every call (at most 10000). Unset or 0: no gap, the default. Socrata publishes no request-rate number ([app tokens](https://dev.socrata.com/docs/app-tokens)), so this is for an operator whose portal answers bursts with 429s. On a hosted server the gap is a queue shared by all users and spends each call's 40 s limit; a request with no turn left inside that limit is refused unsent. A `Retry-After` header on a 429 or 503, in seconds or as a date, is honored whether or not this is set, when the wait ends inside the call's limit. |
| `SKILL_POSTURE` | Skill-guidance posture overlay. Leave unset for a generic deployment. |
| `MAX_RAW_ROWS` | Most rows one `get_data` query returns: the cap on `limit` (a larger one is reduced to it, with a `limit_note`), on `"all"` (every matching row up to it, with `next_offset` when more remain), and on a SoQL statement (sent with a `LIMIT` one row above the cap, so that a `limit_note` appears only when rows were left out). Default 10000. Whatever it is set to, a portal answer over 32 MiB, or a request body over 1 MiB, is refused. |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` | The egress proxy for portal calls, below. |
| `CALLER_LIMITS` | `on` switches on the per-caller request rate for the HTTP transport: 60 MCP requests a minute, of which 30 tool calls, 1,500 a day, and 4 in flight, each answered past its limit with HTTP 429 and `Retry-After` ([HOSTED.md](HOSTED.md)). Unset or any other value: off, so a deployment beside its own application is not limited. |
| `CALLER_LIMIT_PER_MINUTE`, `CALLER_LIMIT_TOOL_CALLS_PER_MINUTE`, `CALLER_LIMIT_PER_DAY`, `CALLER_LIMIT_IN_FLIGHT` | The four numbers above, each a positive whole number; anything else keeps the default. |
| `CLIENT_ADDRESS_HEADER` | The request header that carries the caller's address, set by the edge in front of the server (`cf-connecting-ip` behind Cloudflare). Name only a header the edge sets and a client cannot forge. Unset: the socket's address, which is right when nothing sits in front. |
| `TRUSTED_CLIENT_KEY` | A request whose `X-Trusted-Client-Key` header carries exactly this value is outside the per-caller rate (sessions still count toward the overall limit). Unset: no request is. A secret: set it in the host's settings, never in a file in the repository. |
| `SESSION_IDLE_SECONDS`, `SESSIONS_PER_CALLER`, `SESSIONS_MAX` | Session bounds: a session idle this long closes (default 1800) and at most this many are open overall (default 500), in every deployment; at most this many per address (default 10) when `CALLER_LIMITS=on`. Past a cap the longest-idle session closes; a request on a closed session gets 404. |

**This server has no authentication.** Anything that can reach the port can query portals through it, so it belongs on a private network: an ECS service or a compose stack the application reaches by an internal name, not a public listener. The application in front of it then names this server's host in **its own** `NO_PROXY`, so that its calls to the server stay inside the network rather than being sent to the egress proxy; the server needs no such entry for itself. `/healthz` answers 200 and is the path to give the orchestrator's health check (an ECS task definition's `healthCheck`, Render's `healthCheckPath`); the image declares no `HEALTHCHECK` of its own, because the slim image has no `curl` and a probe would cost a Node process every interval. The server writes no file, so it runs under a read-only root filesystem (`docker run --read-only`); CI measures that, the non-root user and `/healthz` on every change, in the `container-image` job.

**Through an egress proxy.** On a network where outbound traffic must leave through a proxy, set the conventional three and portal calls go through a `CONNECT` tunnel to it:

```bash
HTTPS_PROXY=http://proxy.internal:3128
HTTP_PROXY=http://proxy.internal:3128
NO_PROXY=.internal.example
```

With none of them set nothing is installed and every call is direct, exactly as before these existed. The lower-case spellings are read too and win when both are set; an `https://` destination uses `HTTPS_PROXY` and falls back to `HTTP_PROXY`; `localhost`, `127.0.0.1` and `[::1]` are always exempt and `NO_PROXY` is added to that (entries are exact hosts, or suffixes when they begin with `.` or `*`, optionally `:port`). A proxy address that carries a user and password (`http://user:pass@proxy`) is honoured, sent as `Proxy-Authorization` on the tunnel request, and never logged, but prefer one without: the address is readable by anything that can read the container's environment. A proxy that re-signs TLS is trusted the way Node trusts any private authority, through `NODE_EXTRA_CA_CERTS`. This needs code because axios, this server's HTTP client, reads the same variables but sends `https://` requests to the proxy as plain requests rather than opening a tunnel, which a proxy that admits HTTPS only through `CONNECT` refuses; [`src/utils/outbound-proxy.ts`](src/utils/outbound-proxy.ts) carries the measurement. To see it work locally, run the repository's CONNECT-only proxy and point the container at it:

```bash
node scripts/connect-only-proxy.mjs &      # on the host, 127.0.0.1:3128
docker run --rm -p 8000:8000 -e HTTPS_PROXY=http://host.docker.internal:3128 socrata-mcp-server
node scripts/mcp-portal-call.mjs http://127.0.0.1:8000/mcp data.cityofnewyork.us
```

The proxy prints one `CONNECT data.cityofnewyork.us:443` line per tunnel and `refused` for any plain request it is sent. CI runs the same call from a network whose only way out is that proxy.

## Development

```bash
npm test          # Run tests
npm run build     # Build TypeScript
npm run dev       # Start dev server
npm run lint      # Lint
```

## Related projects

This server is one of four repositories in the Civic AI Tools / Typed Standards project. Analyses run through it can be packaged as a signed, independently verifiable record; [civic-ai-tools](https://github.com/npstorey/civic-ai-tools) is the hub for that architecture.

| Repository | Description |
|-----------|-------------|
| [civic-ai-tools](https://github.com/npstorey/civic-ai-tools) | Starter project that bundles this server with Data Commons MCP for multi-source civic data queries |
| [civic-ai-tools-website](https://github.com/npstorey/civic-ai-tools-website) | Demo website at [civicaitools.org](https://civicaitools.org) — side-by-side comparison of AI with and without live data |
| [typedstandards](https://github.com/npstorey/typedstandards) | The Typed Standards home — verification/producer cores and [typedstandards.org](https://typedstandards.org) |
| [odp-mcp](https://github.com/socrata/odp-mcp) | Socrata's official MCP server (similar functionality, different implementation) |

## Contributing

Contributions are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines.

## Disclaimer

This is a personal project and is not affiliated with, endorsed by, or representative of any employer or organization.

## License

MIT
