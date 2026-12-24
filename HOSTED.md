# The hosted Socrata MCP server: use, limits and logging

This page covers the hosted instance of this server at `https://socrata-mcp.civicaitools.org/mcp`. It also covers any other hostname the maintainer announces for the same service. The page's commit history dates every change; cite it with the date you read it.

## Who runs it

The maintainer of this repository ([github.com/npstorey](https://github.com/npstorey)) runs it as a personal project. No company or public body runs, endorses or funds it. It needs no account and no authentication.

## What it does with your requests

The server forwards each tool call to the public Socrata portal the call names. It returns what the portal answers. The portal sees the server's address, not yours. The server may send its own Socrata app token to a portal; the operator chooses which portals receive the token. It calls any other portal without one, and that portal applies its lower rate for anonymous requests.

## What it logs

The server writes one log line for each step of a request, and each line records the request's shape, never its text. The rules live in [`src/utils/log-summary.ts`](src/utils/log-summary.ts) and are tested in [`src/__tests__/request-log-shape.test.ts`](src/__tests__/request-log-shape.test.ts).

**Logged:**

- **For each HTTP request:** its method, its URL (path and any query string) and its time, and these headers: `User-Agent`, `Accept`, `Content-Type`, `X-Session-Id`, and every `Mcp-*` header, which includes the session id and the MCP protocol version.
- **For each MCP message:** its method, its id and its size in bytes.
- **For each session:** the client's name and version as its `initialize` gives them. A name or version that is not shaped like one is logged by its length. The name is the client's own claim. It identifies traffic in the log and does not control access.
- **For each tool call:** the tool, the portal's hostname, the dataset id, and each argument's length. `limit` and `offset` are logged as numbers. Arguments with a fixed set of values, such as `type`, are logged as their value.
- **For each result:** its count of rows, columns and bytes.
- **For each error:** its class, its codes, the portal's HTTP status, and the length of its message.
- **For each request refused by a limit below:** which limit refused it, and the wait it was given.

**Never logged:**

- the text of a question, query, search phrase or prompt argument;
- the rows of a result, or a portal's error text, which can quote the query back;
- your network address;
- the website's key (see the limits below).

Your address is held in memory only, to count your requests and sessions, and is dropped when its counts expire. The hosting provider and its network edge keep their own request logs, under their own policies, and those can include addresses.

## Limits for each caller

A caller is a network address, as the host's network edge reports it. An IPv6 address counts by its /64.

| Limit | Number |
|---|---|
| MCP requests a minute | 60 |
| of which `tools/call` a minute | 30 |
| MCP requests a day | 1,500 |
| Requests in flight at once | 4 |

- **Windows.** A minute starts at your first request in it. A day starts at your first request that day.
- **What counts as a request.** Each MCP message counts once. A `POST` or `DELETE` holds an in-flight place until its response ends. A `GET` event stream holds no in-flight place; the session limits below bound those streams.
- **Over a limit.** The server answers HTTP `429` with a `Retry-After` header in seconds. The body is a JSON-RPC error (code `-32000`) whose message states the limit in words. A refused request is not counted.
- **The website.** Requests from the project's own demo site, [civicaitools.org](https://civicaitools.org), carry a key the server checks. Those requests are outside these limits.

## Sessions

| Bound | Number |
|---|---|
| A session closes after this long idle | 30 minutes |
| Open sessions from one address | 10 |
| Open sessions overall | 500 |

- **Idle time.** A session is idle when no request on it is open.
- **Past a cap.** Opening a session past your own cap closes your longest-idle session. Past the overall cap, it closes the longest-idle session of any caller. If none is idle, the new session is refused: `429` at your cap, `503` at the overall cap, each with `Retry-After`.
- **A closed session.** A request on a closed or expired session gets `404`. Your client should then start a new session with `initialize`.
- **Closing your own.** Close a session you are done with by sending HTTP `DELETE` with its `Mcp-Session-Id`.

## Cross-origin requests

Any origin may call the server from a browser. The server takes no cookies or credentials, so it does not allow them on cross-origin requests. It exposes the `Mcp-Session-Id`, `MCP-Protocol-Version` and `Retry-After` response headers to browser clients.

## Fair use

- **What it is for.** Exploring and querying public open data from an AI client or an MCP tool.
- **What it is not for.** Bulk downloads, mirroring a portal, or load testing. For heavy or automated use, run your own instance; the [README](README.md) shows how (`npx`, Docker or your own host).
- **Name your client.** Put your client's name and version in `clientInfo` on `initialize`.
- **Clean up and back off.** Close your sessions when you are done, and honour `Retry-After`.

## No guarantee of service

The service is offered as it is, with no guarantee of availability, speed, correctness or continuity. It can change, become more limited, or stop without notice. Data comes from the portals as they publish it. Check anything that matters at the portal itself.
