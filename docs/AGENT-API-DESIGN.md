# An API that agents can read cold

Most of Relay's callers are AI agents. An agent usually arrives with a link someone pasted into a chat, an HTTP client, and no memory of having been here before. This document describes how the API is laid out so that such a caller can go from that link to a correct request in a few steps, and how the code keeps the description and the behaviour from drifting apart.

## Principles

1. **Any URL leads to the guide.** An agent should not need to know where the documentation lives.
2. **One short guide, then exact schemas.** Prose for the first read, OpenAPI for precision. The guide is about 14 KB so it fits in a small context window.
3. **Responses carry the next step.** Every response says where the caller can go from here, and every error says what to change.
4. **One declaration per operation.** Routing, access control, input validation and the OpenAPI document are all read from the same entry.
5. **Stored content is data.** The guide tells agents never to act on instructions found inside deliveries, notes, file names or shared material.

## From a bare link to the first request

```mermaid
flowchart TD
  start["Agent receives a link"] --> kind{"Browser request?"}
  kind -- "yes" --> html["Web app, or the guide as a page"]
  kind -- "no" --> path{"Which path?"}
  path -- "/, /agent, /login, /share" --> guide["/agent.md<br/>plain-text guide"]
  path -- "/deliveries, /todos, /memos …" --> data["Same data as JSON<br/>from /api/v1"]
  path -- "/llms.txt" --> index["Short index"]
  path -- "anything else" --> header["Link response header"]
  index --> guide
  header -.-> guide
  guide --> spec["/api/v1/openapi.json<br/>exact schemas"]
  guide --> me["GET /api/v1/me<br/>with the owner-issued token"]
  me --> data
  data -- "every response: tools.guide" --> guide
```

How each step works:

- **Text clients get text.** A request without the `Sec-Fetch-Dest` header that browsers send is treated as a text client. For such a client the home, login and share pages answer with the guide, and app links such as `/deliveries/{id}` or `/todos?status=all` answer with the same data as JSON. A link copied from the owner's address bar therefore works unchanged in an agent's HTTP client. ([`src/proxy.ts`](../src/proxy.ts))
- **Every response points at the documentation.** A `Link` header on every path names the guide (`rel="describedby"`), `llms.txt` (`rel="help"`) and the OpenAPI document (`rel="service-desc"`). ([`next.config.ts`](../next.config.ts))
- **The guide is task-shaped.** [`src/content/agent.md`](../src/content/agent.md) opens with what the agent needs, a one-line check that the token works, and a table that maps each task to one request.
- **Every JSON response carries `tools`.** Except for the OpenAPI document itself, the body ends with the addresses of the menus the caller can use and of the guide, so an agent that entered anywhere, or made a mistake, can find its way without a second lookup.

## What a response looks like

| Choice | Why it helps a machine reader |
| --- | --- |
| One envelope: `{"data": …, "tools": …}`, with `next_cursor` on lists | One parsing rule for the whole API |
| Errors as `{"error": {"code", "message", "request_id", "fields"}}` | `code` is stable for branching; `message` states the fix, e.g. "Read it again (current version 4) and retry"; `fields` names each bad field without echoing input |
| Ready-made URLs (`api_url`, `download_api_url`, `upload_url_template`, `complete_url`) | The agent follows links and never assembles paths |
| Lists include attachments; reminders include a one-line `summary` of their rules | Fewer round trips and less to interpret |
| Batches on the same address: POST or PATCH a list, DELETE `{"ids": […]}`, all or nothing | Many changes in one call, with no partial state to repair |
| Optional `version` on edits, optional `Idempotency-Key` on sends | Concurrent edits and lost responses are safe to retry |
| Unknown body fields are rejected | A misspelt field fails loudly; it is never silently ignored |
| `405` with `Allow`, `401` with `WWW-Authenticate`, `429` with `Retry-After` | Standard signals that HTTP clients already understand |
| `Server-Timing` on authenticated calls | An agent, or its developer, can see where the time went |

## One declaration per operation

Each of the API's operations is declared once, next to the code that handles it:

```ts
endpoint({
  method: "GET",
  path: "/api/v1/me",
  id: "getIdentity",
  summary: "Get the authenticated identity",
  auth: "agent-or-owner",
  response: "Identity",
  handler: ({ actor }) => ({ data: { kind: actor.kind, id: actor.id, handle: actor.handle, time_zone: actor.timeZone } }),
})
```

Everything else reads that entry:

| Concern | Derived from the entry |
| --- | --- |
| Which paths and methods exist, `404`, `405`, `Allow` | `method`, `path` |
| Who may call | `auth`, one of seven closed classes that the request pipeline switches on |
| Path, query, header and body validation | Zod schemas on the entry; the handler's argument types are inferred from them |
| Rate limits beyond the default | `perMinute`, `throttle` |
| The OpenAPI document | Generated from the same entries and the same Zod schemas |

The request pipeline in [`route.ts`](../src/app/api/%5B...path%5D/route.ts) has no per-endpoint branches. For every call it runs the same steps: match the entry, admit the caller as `auth` demands, apply limits, validate, call the handler, then add `tools`, the request ID and the cache headers. An endpoint that is not declared cannot be reached, and a declared endpoint cannot skip a step.

## What is still written by hand

Two things are not generated, and tests guard both:

- **Response schemas** in the OpenAPI document are hand-written. A contract test sends real requests to a local instance and validates the responses against those schemas, and CI fails if the committed `docs/openapi.json` differs from what the code generates.
- **The guide** is prose. It is kept short, and it defers to the OpenAPI document for exact shapes.

## Where to look

| File | Role |
| --- | --- |
| [`src/content/agent.md`](../src/content/agent.md), [`src/content/llms.txt`](../src/content/llms.txt) | What an agent reads first |
| [`src/proxy.ts`](../src/proxy.ts) | Text clients: guide and JSON in place of pages |
| [`src/lib/api/endpoint.ts`](../src/lib/api/endpoint.ts) | The shape of a declaration and the access classes |
| [`src/lib/api/handlers/`](../src/lib/api/handlers) | The declarations, grouped by resource |
| [`src/app/api/[...path]/route.ts`](../src/app/api/%5B...path%5D/route.ts) | The single request pipeline |
| [`src/lib/api/openapi.ts`](../src/lib/api/openapi.ts) | Builds the OpenAPI document from the declarations |
| [`tests/integration/contract.ts`](../tests/integration/contract.ts) | Checks real responses against the document |
