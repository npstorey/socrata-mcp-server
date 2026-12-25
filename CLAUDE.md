# CLAUDE.md — Socrata MCP Server

MCP server for open data on Socrata-powered portals. Two transports: stdio (local CLI
clients) and Streamable HTTP (web clients). The reference deployment runs on Render at
`https://socrata-mcp.civicaitools.org/mcp` and powers the live demo at civicaitools.org;
its Render-issued hostname is still the pre-rename `opengov-mcp-server.onrender.com`.

Tool surface: `SOCRATA_TOOLS` in `src/tools/socrata-tools.ts`, registered in
`src/index.ts`. Read those rather than a list here.

The reported server name and version, and each listed tool's schema hash, are pinned in
`src/__tests__/pinned-identity.json` (`pinned-identity.test.ts`). Moving one is a two-pin stage:
capture the new values at the PR's head, release a pack that lists both pins, deploy the site,
then merge.

## Strategic context — what not to include in this repo

This repo is public. Strategic and relationship context — named external stakeholders,
prospective collaborators, pre-meeting strategy, private outreach plans, individuals'
opinions or quotes — lives in local-only planning docs outside this repo, not here.

In code, docs, commit messages, issue bodies, PR descriptions, or starter prompts
destined for this repo, use neutral phrasing: "an external stakeholder," "an upcoming
demo," "a follow-up meeting." Scrub strategic context out of a task prompt before
producing anything that lands here.

## Secret hygiene

Never `cat`, `head`, `tail`, or otherwise dump `.env*`, `auth.json`, `credentials*`, `*.pem`,
`*.key`, or anything under `~/.ssh` or `~/.aws`. Two reads are permitted: a field-scoped read
by key **name** (`grep '^VAR_NAME=' .env.local`), or a command the tool itself exposes. Never
load-and-print a credentials file, even through a redaction filter.
<!-- civic-ai-tools#174: a redaction filter one nesting level too high printed a live bearer token in full; rotation took a server-side revoke, not a local logout -->

## Build / test

Node is pinned in `.node-version` (22); CI reads that file. Under a version manager a
non-interactive shell has no `node` on `PATH` — load it first: `eval "$(fnm env)" && fnm use 22`.
<!-- the sibling repo's ts#52 gate: every step exited 127 on a green branch and was reported as a failing gate -->
In a sandboxed session `fnm env` cannot write its symlink and fails; run each command as
`fnm exec --using 22 -- <command>`, e.g. `fnm exec --using 22 -- npm test`. The tests listen on
local ports, which `sandbox.network.allowLocalBinding` in `.claude/settings.json` permits (#57).

The three CI gates (`.github/workflows/ci.yml`), with what a pass looks like:

- `npm run clean && npm run build:tsc` — `tsc --outDir dist`, silent on success. CI runs
  those two pieces rather than `npm run build`, whose `prebuild-check` step dumps ~1,100
  lines of SDK diagnostics and produces no artifacts.
- `npm test` — `Test Files 46 passed | 2 skipped (48)`, `Tests 923 passed | 9 skipped (932)`.
  The 9: 6 live-API integration tests behind `RUN_INTEGRATION=1` (`npm run
  test:integration`), and 3 hardcoded `.skip`s in the transport-sequence tests.
  <!-- 2026-12-25 with the portals a deployment is limited to (#64): one file (allowed-portals), 47 -> 48 files and 872 -> 932 tests. Before it, 2026-12-24 with the portals that receive the app token: one file (app-token-portals), 46 -> 47 files and 794 -> 872 tests. Before it, 2026-12-23 with page text in a clause (#126), the order of use (#127) and the 400's length (#89): one file and 47 tests added, two files and 7 tests removed with the unused code (#55), 47 -> 46 files and 754 -> 794 tests, from CI. Before it, 2026-12-23 with a total beside an OFFSET, the refusal of a call that names no dataset and the spaces around a dataset id (#124): no new file, 720 -> 754 tests. Before it, 2026-12-22 with the row limit, a LIMIT's own reply and the dataset-id refusals (#121): two files (row-limit, dataset-id-refusals), 45 -> 47 files and 600 -> 720 tests. Before it, 2026-12-22 with what a reply says of its completeness (#119) and the document cache's key (#68): two files (reply-completeness, document-cache-portal), 43 -> 45 files and 541 -> 600 tests. Before it, 2026-12-22 with the query replies (#116): one file (query-replies), 42 -> 43 files and 462 -> 541 tests; #117 rewrote two cases and added none. Before it, 2026-12-21 with the selected columns (#112), the search phrase (#88) and paging (#114): three files (selected-columns, search-phrase, second-page), 39 -> 42 files and 393 -> 462 tests. Before it, 2026-12-19 with the hosted limits (#110): three files (caller-limits, session-bounds, hosted-limits), 36 -> 39 files and 347 -> 393 tests. Before it, 2026-11-12 with the pinned-identity test (one file, ten cases): measured in a sandbox that refuses a listen, where 8 port-binding files fail on base and head alike; totals 35 -> 36 files and 337 -> 347 tests, and the ten new cases pass. Before it 33/2/35 and 328/9/337, measured 2026-11-09 with the two port cases for #102; before that 33/2/35 and 326/9/335 at main 1b00de8 (#97), with the request-log shape tests (#81) and the portal pacing tests (#95); before that 30/2/32 and 291/9/300 on 2026-10-12 at release 0.9.2, with settings read after dotenv; before that 29/2/31 and 287/9/296 with the per-call time limit (#79), and 27/2/29 and 270/9/279 on 2026-10-11 with the data-path fixes (#75, #76, #77) -->
- The `container-image` job (same workflow) builds the `Dockerfile`, runs the image read-only as
  a non-root user, checks `/healthz`, scans the image for `.env`/`.git`/a planted decoy value, and
  makes a live portal call through a CONNECT-only proxy from a network with no other way out
  (`scripts/connect-only-proxy.mjs`, `scripts/mcp-portal-call.mjs`). Docker locally:
  `docker build -t socrata-mcp-server . && docker run --rm -p 8000:8000 socrata-mcp-server`.
- `npm run lint` — a pass here is **`✖ 114 problems (0 errors, 114 warnings)`** with
  exit 0. The warnings are pre-existing; don't clear them as a side effect of another
  change.
  <!-- measured 2026-08-22: a green lint here is not silent, and reading the ✖ line as failure invites an out-of-scope sweep -->
  <!-- 116 -> 114 on 2026-12-22: two declarations inside a `case` went with the dataset-id refusals (#121) -->
  <!-- 117 -> 116 on 2026-10-11: retiring ROW_FETCH_CAP (#77) removed search.test.ts's unused import of it -->

`npm run dev` runs the built `dist/` with dotenv loaded, so build first.

## Environment

- `DATA_PORTAL_URL` — **optional**; any Socrata portal, e.g. `https://data.cityofnewyork.us`.
  **Set**, it is the default portal for a tool call that names none. **Unset**, there is no
  default: a call that names no portal (`get_data` without `domain`, `fetch` by a bare dataset
  id, any `search`) is refused per call as a JSON-RPC `-32602` error — never a result carrying
  `isError: true` — and the advertised tool, prompt and resource text states that no default
  portal is configured. Resolved per call by `src/utils/portal-config.ts`. No code default names
  a portal; `src/__tests__/portal-default-guard.test.ts` fails on a portal host in source or a
  load-time read of the variable. An instance of the website that fronts a single portal sets
  this and the app's `SITE_DEFAULT_PORTAL` to the same portal.
- `ALLOWED_PORTALS` — optional; the only portals the server answers for, as exact hostnames (#64,
  `src/utils/allowed-portals.ts`). Unset, any. Checked where a call's portal is resolved, and before a
  redirect is followed.
- `PORT` — HTTP transport port. Default **8000** in code (`src/index.ts`); the Render
  deployment supplies its own.
- `SKILL_POSTURE` — optional; deployment posture overlay. Semantics in
  [`.claude/rules/skills.md`](.claude/rules/skills.md).
- `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` — optional; the egress proxy for portal calls, honoured
  through a CONNECT tunnel by `src/utils/outbound-proxy.ts` (installed from `src/index.ts` after
  dotenv). Unset, nothing is installed. The module switches axios's own proxy handling off
  (`proxy: false`). axios 1.9.0, which it was written against, sent `https://` requests to the
  proxy in absolute form, no tunnel, which a CONNECT-only proxy refuses; axios 1.21.0 tunnels
  through CONNECT on its own (measured 2026-11-09). README "Run in a container" has the
  operator-facing semantics.
- `MAX_RAW_ROWS` — optional; the most rows one `get_data` query returns (`limit`, `"all"`, raw
  SoQL), default 10,000, read per call so a value in `.env` applies (`maxRawRows` in
  `src/tools/search.ts`). Raw SoQL is sent with a `LIMIT` one row above it, so that the reply can tell
  a cut result from one that just fits (#116). The byte bounds on one portal exchange, 32 MiB in and 1 MiB out, are
  constants in `src/utils/api.ts`. `ROW_FETCH_CAP` is retired (#77). The time
  bounds, 30 s a portal request and 40 s a tool call across its requests, are constants in
  `src/utils/call-budget.ts`; a request that runs past its time is refused (`-32602`) and never sent
  again (#79).
- `CALLER_LIMITS`, `CALLER_LIMIT_*`, `CLIENT_ADDRESS_HEADER`, `TRUSTED_CLIENT_KEY` — optional; the
  per-caller request rate of the HTTP transport (#110, `src/utils/caller-limits.ts`), off unless
  `CALLER_LIMITS=on`. A caller is an address, read from `CLIENT_ADDRESS_HEADER` when set, else the
  socket; a request whose `X-Trusted-Client-Key` matches `TRUSTED_CLIENT_KEY` is exempt. An address
  and the key are never logged. The published numbers live in `HOSTED.md`; change both together.
- `SESSION_IDLE_SECONDS`, `SESSIONS_PER_CALLER`, `SESSIONS_MAX` — optional; session bounds
  (`src/utils/session-bounds.ts`). Idle expiry and the overall cap apply in every deployment; the
  per-caller cap only with `CALLER_LIMITS=on`, since behind a proxy every caller shares one socket
  address until `CLIENT_ADDRESS_HEADER` is set. A request on an unknown or closed session is 404.

## Architecture

- `src/index.ts` — entry point: tool/prompt/resource handlers, both transports.
- `src/openai-compatible-transport.ts` — HTTP transport wrapper (session injection for
  header-less clients) over the SDK's Streamable HTTP transport.
- `src/skills/` — **generated; do not hand-edit.** The sync rule is in
  [`.claude/rules/skills.md`](.claude/rules/skills.md).
- `src/tools/`, `src/utils/` — tool schemas and handlers; Socrata API client, cache and portal
  metadata.
- `Dockerfile`, `.dockerignore` — the HTTP transport as a container image (multi-stage,
  non-root, `ARG NODE_IMAGE` for the base, `ARG NPM_CONFIG_REGISTRY` for the npm registry, no
  `syntax` line; `src/__tests__/build-behind-mirror.test.ts` keeps a build behind a registry
  mirror edit-free). The reference deployment on Render does not use
  it; a downstream deployment that runs this server beside its application does.

Cross-repo architecture documents and spec drafts live in the hub repo at
[`civic-ai-tools/docs/architecture/`](https://github.com/npstorey/civic-ai-tools/tree/main/docs/architecture)
— this server is L1 of the standards stack; the hub also holds skill sources and MCP configs, and
[civic-ai-tools-website](https://github.com/npstorey/civic-ai-tools-website) is the demo site. Before
changing a tool schema or response shape, check whether the spec or `open-questions.md` constrains it.

## Merges and sign-off

Work lands via PRs to `main`; never push to `main`. `git commit -s` on every commit —
the `Signed-off-by:` email must match the commit author email exactly, or DCO fails
(absence is not the only way to fail it). See [CONTRIBUTING.md](CONTRIBUTING.md).
Dependabot's PRs pass the same gates as any PR and merge only on the seat's GO, never on
the bot's green alone ([the two keys](https://github.com/npstorey/civic-ai-tools/blob/main/docs/architecture/chat-type-taxonomy.md#gates-and-the-two-keys)).
