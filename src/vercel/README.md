# Vercel image

A deployable [B3nd](https://jsr.io/@bandeira-tech) node — two Vercel
Edge Functions backed by a single Neon Postgres database via
b3nd-save's `PostgresStore`. No WebSocket (Vercel free-tier doesn't
support long-lived upgrades); NDJSON `/api/v1/observe` is the
substitute.

This is one of the images in [`b3nd-free`](../../README.md) — a fully
wired b3nd node packaged as a deployable artifact, targeting Vercel
Edge + Neon. The libs (`b3nd-core`, `b3nd-move`, `b3nd-save`) ship
from JSR.

## Surface

```
api/v1/[...path].ts                                (HTTP-API function)
  GET   /api/v1/status                  rig status + image info
  POST  /api/v1/receive?u=<b64-uri>     batch write (b3nd wire codec)
  POST  /api/v1/read?u=<b64-url>        batch read
  POST  /api/v1/observe?u=<b64-url>     NDJSON observe stream
  *     /api/v1/mcp                     MCP Streamable HTTP
  *     /api/v1/content/*               404 (use the content function)

api/v1/content/[...uri].ts                         (Content function)
  GET   /api/v1/content/<urlenc-uri>    single-URI read, raw bytes out
  POST  /api/v1/content/<urlenc-uri>    single-URI write, raw body in
```

Both functions run on Vercel's Edge runtime (V8 isolates). Each warm
isolate holds its own `Rig` instance, cached on `globalThis`. Both
talk to the **same** Neon database via `DATABASE_URL`, so reads from
one function see writes from the other immediately.

## Topology

```
                ┌──────────────────────────────┐
   client ─┬──► │ api/v1/[...path].ts          │──┐
           │    │   (HTTP + MCP)               │  │
           │    └──────────────────────────────┘  ▼
           │    ┌──────────────────────────────┐ ┌─────────────────────┐
           └──► │ api/v1/content/[...uri].ts   │►│ Neon Postgres       │
                │   (GET/POST bytes)           │ │  • PostgresStore    │
                └──────────────────────────────┘ │  • b3nd_BYTES_data  │
                                                 └─────────────────────┘
```

Each isolate's `Rig` wraps a `SaveClient` over a `PostgresStore` over
the Neon pool. The store is provisioned lazily — `provisionEntity`
runs `CREATE TABLE IF NOT EXISTS` on first cold start.

## Layout

```
src/vercel/                       (within the b3nd-free repo)
├── package.json                  # JSR @jsr/* shim + @neondatabase/serverless
├── vercel.json
├── tsconfig.json
└── api/
│   └── v1/
│       ├── [...path].ts          # status/receive/read/observe/mcp
│       └── content/
│           └── [...uri].ts       # content GET/POST → raw bytes
└── lib/
    ├── rig.ts                    # per-isolate Rig + PostgresStore + Neon pool
    └── cors.ts                   # shared CORS + structured logging
```

## Dependencies

Installed from JSR via npm's `@jsr/*` shim (configured in `.npmrc`):

```
@jsr/bandeira-tech__b3nd-core      0.22.0    (pinned, see overrides)
@jsr/bandeira-tech__b3nd-move      ^0.17.1
@jsr/bandeira-tech__b3nd-save      0.8.1
@neondatabase/serverless           ^0.10.0
```

Plus `vercel` (CLI) and `typescript` as devDeps.

## Run locally

You need a Neon database first — see [DEPLOY.md](./DEPLOY.md) for the
one-time setup. Then:

```sh
npm install
echo "DATABASE_URL=postgres://..." > .env.local
npm run dev            # vercel dev — both functions on :3000
```

Smoke:

```sh
curl http://localhost:3000/api/v1/status
curl -X POST --data-binary "hi" "http://localhost:3000/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"
curl "http://localhost:3000/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"   # → "hi"
```

## Deploy

```sh
npm run deploy         # vercel --prod
```

See [DEPLOY.md](./DEPLOY.md) for the Neon provisioning, env-var setup,
and the lib-bump-and-redeploy playbook.

## Why no WebSocket?

Vercel's free tier doesn't support long-lived connections on either
serverless or Edge functions. The substitute is HTTP NDJSON streaming
on `/api/v1/observe`, which b3nd-move's `HttpClient.observe()` already
consumes the same way it consumes the WebSocket variant — the caller
loop is unchanged.

If you need WS, deploy the [cloudflare image](../cloudflare/README.md)
instead — Cloudflare Durable Objects support WebSocket upgrades on
the free tier.

## Related

- [`@bandeira-tech/b3nd-core`](https://jsr.io/@bandeira-tech/b3nd-core) — Rig, identity, routing primitives
- [`@bandeira-tech/b3nd-move`](https://jsr.io/@bandeira-tech/b3nd-move) — HTTP/WS/MCP transports
- [`@bandeira-tech/b3nd-save`](https://jsr.io/@bandeira-tech/b3nd-save) — pluggable stores (memory, SQLite, Postgres, …)

## License

MIT. See [LICENSE](../../LICENSE).
