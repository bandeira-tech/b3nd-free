# cf.demo.b3nd

A deployable [B3nd](https://jsr.io/@bandeira-tech) node — two
Cloudflare Workers + one Durable Object holding the single Rig +
persistent SqliteStore. WebSocket lives on the same DO.

This image is one of several B3nd "node images" — a fully wired b3nd
node packaged as a deployable artifact. The libs (`b3nd-core`,
`b3nd-move`, `b3nd-save`) ship from JSR; this repo is the integration
example targeting Cloudflare Workers + DO.

**Surfaces this image exposes** (URLs are deployment-specific — fill
in your own subdomain):

| Service             | Owns                              |
|---------------------|-----------------------------------|
| HTTP API + WS + MCP | `B3ndDo` class (script-owner)     |
| Content API         | cross-script binding to same DO   |

## Surface

```
cf-demo-b3nd                                       (HTTP-API worker)
  GET   /api/v1/status                  rig status + image info
  POST  /api/v1/receive?u=<b64-uri>     batch write (b3nd wire codec)
  POST  /api/v1/read?u=<b64-url>        batch read
  POST  /api/v1/observe?u=<b64-url>     NDJSON observe stream
  *     /api/v1/mcp                     MCP Streamable HTTP
  GET   /api/v1/ws                      WebSocket upgrade → wsApi on DO
  *     /api/v1/content/*               404 (use the content worker)

cf-demo-b3nd-content                               (Content worker)
  GET   /api/v1/content/<urlenc-uri>    single-URI read, raw bytes out
  POST  /api/v1/content/<urlenc-uri>    single-URI write, raw body in
  *     anything else                   404
```

Both Workers are stateless. Every request gets forwarded to the
singleton DO instance (`idFromName("rig")`) where the actual work
happens. Forwarding is `stub.fetch(request)` — Cloudflare passes the
Request straight through, including WebSocket upgrades.

## Topology

```
                ┌──────────────────────────────┐
   webrig ─┬──► │ cf-demo-b3nd   (HTTP + WS)   │──┐
           │    └──────────────────────────────┘  │
           │                                      ▼
           │    ┌──────────────────────────────┐ ┌──────────────────────┐
           └──► │ cf-demo-b3nd-content         │►│ B3ndDo (singleton)   │
                └──────────────────────────────┘ │  • Rig                │
                                                 │  • SaveClient         │
                                                 │  • SqliteStore over   │
                                                 │    ctx.storage.sql    │
                                                 │  • wsApi attached     │
                                                 └──────────────────────┘
```

Storage lives in `ctx.storage.sql` (DO SQLite). The b3nd-save
`SqliteStore` plugs in via a tiny `SqliteExecutor` adapter — five
lines of glue. `BYTES_ENTITY` is the only provisioned entity; opaque
bytes round-trip.

The DO's `fetch` handler does one thing per request type:

```ts
if (req.headers.get("upgrade") === "websocket") {
  // WebSocketPair + server.accept() + wsApi(this.rig)(server)
}
if (path.startsWith("/api/v1/mcp"))     return mcpHttpApi(...)(req);
if (path.startsWith("/api/v1/content/")) return content{Get,Post}Api(...)(req);
return httpApi(...)(req);
```

So both Workers — including the content one with no DO class of its
own — share a single Rig instance and a single SQLite database.

## Layout

```
cf.demo.b3nd/
├── package.json              # JSR @jsr/* shim
├── wrangler.toml             # cf-demo-b3nd (HTTP worker, owns B3ndDo)
├── wrangler.content.toml     # cf-demo-b3nd-content (cross-script DO)
├── tsconfig.json
└── src/
    ├── durable-object.ts     # B3ndDo class — Rig + SqliteStore + wsApi
    ├── http-worker.ts        # entry for cf-demo-b3nd
    ├── content-worker.ts     # entry for cf-demo-b3nd-content
    └── lib/forward.ts        # shared CORS + DO forwarder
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
npm run dev            # cf-demo-b3nd        on :8787
npm run dev:content    # cf-demo-b3nd-content on :8789 (separate term)
```

Then:

```sh
curl http://localhost:8787/api/v1/status
curl -X POST --data-binary "hi" http://localhost:8789/api/v1/content/bytes://demo/hi
curl http://localhost:8789/api/v1/content/bytes://demo/hi   # → "hi"
```

DO state persists across `wrangler dev` restarts in `.wrangler/state/`.

## Deploy

```sh
npm run deploy           # both workers, http then content
npm run deploy:http      # just the HTTP worker
npm run deploy:content   # just the content worker
npm run tail             # stream JSON request/response logs from http worker
npm run tail:content     # ditto for content worker
```

If `CLOUDFLARE_API_TOKEN` is set in the shell with the wrong scopes,
prefix with `env -u CLOUDFLARE_API_TOKEN` so wrangler falls back to
the cached OAuth token from `wrangler login`.

## Verifying the WebSocket

Against a local `wrangler dev`:

```ts
import { WebSocketClient } from "@jsr/bandeira-tech__b3nd-move/ws/client";
import { HttpClient } from "@jsr/bandeira-tech__b3nd-move/http/client";

const ws = new WebSocketClient({ url: "ws://localhost:8787/api/v1/ws" });
const http = new HttpClient({ url: "http://localhost:8787" });

const ac = new AbortController();
(async () => {
  for await (const batch of ws.observe(["bytes://demo/**"], ac.signal)) {
    console.log("fired:", batch);
  }
})();

await http.receive([["bytes://demo/live", new TextEncoder().encode("hello")]]);
// → console: fired: [ 'bytes://demo/live' ]
```

For a deployed instance, swap to `wss://<your-worker>/api/v1/ws` and
`https://<your-worker>`.

## Next images

This folder is one image. Future images live next to it as their own
folders (e.g. `fly.api.b3nd`, `aws.lambda.b3nd`, `cf.kv.b3nd`) sharing
the same wiring approach with different transport hosts and backends.

## Related

- [`@bandeira-tech/b3nd-core`](https://jsr.io/@bandeira-tech/b3nd-core) — Rig, identity, routing primitives
- [`@bandeira-tech/b3nd-move`](https://jsr.io/@bandeira-tech/b3nd-move) — HTTP/WS/MCP transports
- [`@bandeira-tech/b3nd-save`](https://jsr.io/@bandeira-tech/b3nd-save) — pluggable stores (memory, SQLite, Postgres, …)

## License

MIT. See [LICENSE](./LICENSE).
