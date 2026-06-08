# Brief — Make b3nd-move's MCP service usable over HTTP and WS

Hand this whole file to the other agent. It's self-contained.

## Context

`b3nd-move` already ships an MCP service: `src/mcp/service.ts` exports
`buildMcpServer(rig, opts)` which returns a bare `@modelcontextprotocol/sdk`
`Server` instance with three tools (`b3nd_receive`, `b3nd_read`,
`b3nd_status`). Today the only wired transport is stdio — see
`/Users/m0/ws/b3nd-move/dev/serve.ts` (the `mcpTransport()` branch) which
imports `StdioServerTransport` directly.

`b3nd-move` also ships pure-`fetch` services for HTTP (`src/http/service.ts`,
`src/http-get-content/service.ts`, `src/http-post-content/service.ts`) and
a `Deno.upgradeWebSocket`-based WS service
(`src/ws/service.ts`). Each returns a single `(Request) => Response` handler
that hosts mount into their runtime of choice (Deno.serve, Hono, Express,
**Cloudflare Workers**, etc).

The gap: MCP has no equivalent. A consumer that wants MCP cannot stack it on
the same fetch handler as `httpApi`. The downstream `cf.demo.b3nd` worker
at /Users/m0/ws/cf.demo.b3nd is blocked from offering MCP for this reason.

## Goal

Add two MCP transports to `b3nd-move` that mirror the existing transport
shape, so a consumer can do:

```typescript
import { mcpHttpApi } from "@bandeira-tech/b3nd-move/mcp/http/service";
import { mcpWsApi } from "@bandeira-tech/b3nd-move/mcp/ws/service";

Deno.serve({ port: 3000 }, mcpHttpApi(rig));
Deno.serve({ port: 8080 }, mcpWsApi(rig));
```

— and on Cloudflare Workers, drop the same `mcpHttpApi(rig)` into a `fetch`
handler with no Node-only dependencies.

## The MCP transport spec

Use the **Streamable HTTP transport** from the MCP spec, revision
`2025-03-26`. Read the spec at
<https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#streamable-http>
before designing the API. Summary of what it requires:

- **Single endpoint path** (the spec recommends `/mcp`; we'll align with
  b3nd-move's convention and use `/api/v1/mcp`).
- **POST** with `Content-Type: application/json`, body is a single
  JSON-RPC message or a batch. Response is either:
  - `Content-Type: application/json` for a unary response, or
  - `Content-Type: text/event-stream` for an SSE stream of zero or more
    server→client messages, terminated by the server.
- **GET** to the same endpoint opens an SSE stream for server→client
  notifications outside of a request/response pair. Optional; can be 405 in
  v1.
- **DELETE** to terminate a session (optional in v1).
- **`Mcp-Session-Id` header** — server can issue one in the response to
  `initialize`; client echoes it on subsequent requests. Sessions are how
  long-lived state (subscriptions, server-sent notifications) is keyed.

For WebSocket, MCP doesn't have an official spec yet — design a minimal
JSON-RPC-over-WS framing (one JSON-RPC message per frame) and document it
locally. WS is "best-effort", lower priority than the HTTP transport.

## Constraints

1. **CF-Workers-clean.** No `node:`, no Deno-only, no Node `http` types in
   `src/mcp/http/`. `(Request) => Response` only. The `ws/service.ts`
   pattern is the model — it uses `Deno.upgradeWebSocket` which is the one
   permitted Deno-ism for the WS side; for the HTTP/SSE side stick to web
   standards (`ReadableStream`, `TextEncoderStream`, `Response`).
2. **Reuse `buildMcpServer`.** Don't reinvent the tools — the JSON-RPC
   dispatch is already there, just plug a new `Transport` into it.
3. **Match the existing service shape.** Every other transport in this
   package follows the same template:
   - file: `src/<transport>/service.ts`
   - exports: `<transport>Api(rig, options?): (req: Request) => Response`
   - co-located README at `src/<transport>/README.md` with the same
     section structure as `src/http/README.md`.
4. **Test parity.** `src/mcp/` already has `testing/mcp-spec.ts` used by
   the in-memory test. Add equivalent over-the-wire tests for the new
   transports that drive the official `@modelcontextprotocol/sdk` *client*
   through `InMemoryTransport` for the spec layer and through a real
   fetch loopback for the transport layer.
5. **Npm build inclusion.** Update `scripts/build-npm.ts` to add the new
   entry points so consumers using the npm package (not JSR) also get
   them. See the existing entries — pattern is `{ name, path }`.

## Implementation sketch

A working starting point for the HTTP transport — adapt, don't blindly
paste:

```
src/mcp/http/
├── service.ts          ─ mcpHttpApi(rig, options?) — the public fetch handler
├── transport.ts        ─ class FetchStreamableHttpTransport implements Transport
├── session.ts          ─ session id mint, lookup, GC (in-memory Map by default;
│                          accept an injectable store for non-isolate hosts)
├── README.md
└── service.test.ts
```

`FetchStreamableHttpTransport` mirrors the MCP SDK's
`StreamableHTTPServerTransport` (`@modelcontextprotocol/sdk/server/streamableHttp.js`)
shape, but reads/writes through `Request`/`Response` instead of node http
req/res. Look at the SDK source for the exact JSON-RPC framing rules and
SSE keepalive behavior — don't rederive them. The SDK file is the spec
implementation.

For the WS transport:

```
src/mcp/ws/
├── service.ts          ─ mcpWsApi(rig, options?) — Deno.upgradeWebSocket
├── transport.ts        ─ class WebSocketServerTransport implements Transport
├── README.md
└── service.test.ts
```

One JSON-RPC message per frame. No SSE concerns; no session header
(connection IS the session).

## API options surface

Keep it minimal. For both transports:

```ts
interface McpHttpApiOptions {
  /** Endpoint path. Default: "/api/v1/mcp". */
  path?: string;
  /** MCP server name / version reported in `initialize`. */
  serverInfo?: { name?: string; version?: string };
  /** Session store, for hosts that need persistence across isolates. */
  sessions?: SessionStore;
}
```

`SessionStore` is a small `{ get, set, delete }` interface. Default impl
is an in-memory `Map`. This is what lets a Cloudflare Worker plug in a KV
or Durable Object for cross-isolate session continuity.

## Deliverables

1. `src/mcp/http/service.ts` + supporting files, with the documented surface.
2. `src/mcp/ws/service.ts` + supporting files.
3. Tests: over-the-wire transport tests for both, plus the existing MCP
   spec tests for both (so behavior parity is enforced).
4. README files mirroring `src/http/README.md` structure.
5. `scripts/build-npm.ts` updated to publish both entry points.
6. Bump `version` in `deno.json`. The current MCP-stdio-only version is
   `0.15.x`; this is additive and CF-compatible, so `0.16.0` is the right
   bump (minor for new feature, no API breakage).
7. CHANGELOG / release notes paragraph explaining what's new and why
   (Cloudflare/Workerd compatibility + parity with http/ws/grpc transport
   shape).

## Working conventions (from b3nd-move's CLAUDE.md)

- Branch + worktree: `git worktree add .claude/worktrees/mcp-fetch-transports -b mcp-fetch-transports`
- Commit + push at least a WIP at end of session.
- Open a PR when done; remove the worktree after merge.
- Don't add convenience wrappers, defaults on required knobs, or
  serialization sugar inside the transport — same rules as the rest of
  the package.

## Verification target

When done, `cf.demo.b3nd` (at /Users/m0/ws/cf.demo.b3nd) should be able to:

```typescript
import { mcpHttpApi } from "@jsr/bandeira-tech__b3nd-move/mcp/http/service";

// ... existing rig wiring ...
const mcp = mcpHttpApi(rig);

// path-route:
if (url.pathname.startsWith("/api/v1/mcp")) return mcp(request);
```

…and serve MCP to Claude Desktop / Cursor / other MCP clients through the
standard Streamable HTTP transport, in the same isolate as the existing
HTTP and content endpoints, deployed on Cloudflare Workers.
