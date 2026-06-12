# cf.demo.b3nd

A deployable B3nd node — four HTTP transports sharing one Rig and one
in-memory backend, behind a single CF Worker fetch handler.

**Live:** https://cf-demo-b3nd.rafaelbandeira3.workers.dev

## Surface

```
GET   /api/v1/status                  rig status + image info
POST  /api/v1/receive?u=<b64-uri>     batch write (b3nd wire codec)
POST  /api/v1/read?u=<b64-url>        batch read
POST  /api/v1/observe?u=<b64-url>     NDJSON observe stream
GET   /api/v1/content/<urlenc-uri>    single-URI read, raw bytes out
POST  /api/v1/content/<urlenc-uri>    single-URI write, raw body in
*     /api/v1/mcp                     MCP Streamable HTTP (POST JSON-RPC,
                                      GET SSE, DELETE to close session)
```

`httpApi` serves the first four; `httpGetContentApi` / `httpPostContentApi`
serve the content facets; `mcpHttpApi` serves MCP per the 2025-03-26
Streamable HTTP transport spec. They share one Rig with `["**"]` patterns
on every route — the rig-level "accept everything" — backed by `MemoryStore`
(b3nd-save) over `BYTES_ENTITY`.

Everything is opaque bytes on the storage side. The content endpoints
respond `application/octet-stream` regardless of input content-type. The
content-type sent on POST is **not** preserved (BYTES_ENTITY has no field
for it). If you want content-type round-tripping, drop BYTES_ENTITY and use
a custom entity with a `contentType` field on top.

## Cold-isolate gotcha — read before judging the demo

State lives in the V8 isolate's heap. **Cloudflare runs multiple isolates
per worker**, so back-to-back requests can land on different isolates with
different (or empty) state. A typical sequence:

```
POST /api/v1/content/...  → isolate A stores
GET  /api/v1/content/...  → isolate A → 200, body returned
GET  /api/v1/content/...  → isolate B → 404, never seen this URI
```

This is correct behavior for `MemoryStore` on Workers, not a bug. The next
image in this set will swap the backend for one with persistence (KV / R2 /
Durable Objects / D1 / external Postgres) — the rig wiring won't change.

## Layout

```
cf.demo.b3nd/
├── package.json       # JSR-published b3nd-{core,move,save} via @jsr/* shim
├── wrangler.toml      # CF Worker config
├── tsconfig.json
└── src/worker.ts      # rig wiring + path-routed fetch handler
```

## Dependencies

Installed from JSR via npm's `@jsr/*` shim (configured in `.npmrc`):

```
@jsr/bandeira-tech__b3nd-core   0.22.0    (pinned, see overrides)
@jsr/bandeira-tech__b3nd-move   ^0.17.1
@jsr/bandeira-tech__b3nd-save   ^0.8.0
```

The override pins `b3nd-core` to a single physical install — b3nd-move
transitively pins `^0.20.0`, which npm can't dedupe with our top-level
`^0.22.0` (semver `^0.x` ranges don't flex across minors). The override
forces one copy, killing TS identity duplication.

## Run locally

```sh
npm install
npm run dev
```

Then:

```sh
curl http://localhost:8787/api/v1/status
```

Local dev runs in a single isolate, so the cold-isolate gotcha doesn't bite.

## Deploy

```sh
npm run deploy   # may need CLOUDFLARE_API_TOKEN= prefix if a token is in env
npm run tail     # stream JSON request/response logs
```

## Next images

This folder is one image. Future images live next to it as their own folders
(e.g. `fly.api.b3nd`, `aws.lambda.b3nd`, `cf.kv.b3nd`) sharing the same
wiring approach with different transport hosts and backends.
