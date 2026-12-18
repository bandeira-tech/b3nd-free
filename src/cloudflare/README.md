# Cloudflare image

A deployable [B3nd](https://jsr.io/@bandeira-tech) node — two
Cloudflare Workers + one Durable Object holding the single Rig +
persistent SqliteStore. WebSocket lives on the same DO.

This is one of the images in [`b3nd-free`](../../README.md) — a fully
wired b3nd node packaged as a deployable artifact, targeting
Cloudflare Workers + DO. The libs (`b3nd-core`, `b3nd-move`,
`b3nd-save`) ship from JSR.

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

## Conformance

Checked on 2026-12-18 with the black-box runner in `b3nd-move`
(`deno run --allow-net conformance/run.ts http://127.0.0.1:8787`, branch
`feat/protocol-draft-0`) against `wrangler dev`, on `b3nd-core` 0.26.1,
`b3nd-move` 0.21.0 and `b3nd-save` 0.14.0:

```
must 12/12 · profile 4/4 · gaps 8 open, 0 closed
```

Three of the open gaps are specific to this image's store and worth knowing
before deploying it:

- **A listing fails once its prefix reaches about 50 bytes.** Durable Object
  SQLite caps the length of a `LIKE` pattern, and `SqliteStore` lists with one.
  `?fn=ls`, `?fn=find` and `?fn=count` then answer `500` with "LIKE or GLOB
  pattern too complex". Ordinary URIs get there quickly.
- **A listing prefix ignores ASCII case.** `LIKE` folds case in SQLite, so a
  listing under `…/Alice/` also returns what is under `…/alice/`.
- **`?fn=ls` needs a trailing slash on its prefix.** Without one it answers
  `[]`, where the memory store lists the direct children.

The first two have a fix on the `b3nd-save` branch
`fix/count-through-bytes-mapper`, unreleased. With that change applied by hand
to the installed package, the same run answers `gaps 6 open, 2 closed`. This
image picks it up with the next `b3nd-save` release.

## Open mode

As it ships, this image accepts any URI from anyone, of any size, at any
rate, and keeps it for ever. That is fine for a private node and not for
one anyone can reach. Open mode bounds what a stranger can do.

It is off unless configured. With none of the settings below present the
image behaves exactly as it did before open mode existed, so a deployment
that upgrades and changes nothing sees no difference.
[`wrangler.open.example.toml`](./wrangler.open.example.toml) is an open
node with every setting filled in.

| Setting                  | What it bounds                                                  |
|--------------------------|-----------------------------------------------------------------|
| `B3ND_OPEN_PREFIXES`     | The URIs the node serves: comma-separated prefixes              |
| `B3ND_MAX_PAYLOAD_BYTES` | Bytes in one payload                                            |
| `B3ND_MAX_BATCH`         | Outputs in one `receive`                                        |
| `B3ND_MAX_LOCATORS`      | Locators in one `read`, and patterns in one `observe`           |
| `B3ND_MAX_OUTPUTS`       | Outputs the node holds                                          |
| `B3ND_TTL_SECONDS`       | Seconds an output is kept after it was last written             |
| `RATE` (a binding)       | `receive` and `read` calls per caller address                   |

Each of the first six is a `[vars]` entry. Absent or empty means that
bound is off. Any one of them turns open mode on, and with it the rule
under "Only the HTTP binding is served" below. A value that is not a
positive integer stops the node, and every request answers `500` until it
is fixed: a mistyped cap must not become no cap. A prefix is a path, so
one written without its final `/` gets it.

With `mutable://open/b3nd-conformance/` among the prefixes, the
conformance run above answers the same in open mode: `must 12/12 ·
profile 4/4 · gaps 8 open, 0 closed`, checked on 2026-12-18 against
`wrangler dev -c wrangler.open.example.toml`.

### What a caller sees

One output refused is that output's result. The call still answers `200`
and the other outputs in the batch are decided on their own:

- a URI that is not under a prefix:
  `This node only accepts URIs under <prefix> or <prefix>`
- a payload over the cap: `Payload exceeds <n> bytes on this node`
- a new URI when the node holds `B3ND_MAX_OUTPUTS` outputs:
  `This node is full; try again later`. A URI the node already holds can
  still be rewritten.

A call the node will not decide answers `400` with the reason as text:

- more outputs than `B3ND_MAX_BATCH`, or more locators than
  `B3ND_MAX_LOCATORS`;
- a `read` or an `observe` of a locator that is not under a prefix;
- a listing that does not sit inside one space.

A space is a prefix plus one whole path segment: under
`mutable://open/learn/`, the space `abc` is everything below
`mutable://open/learn/abc/`. A listing (`?fn=ls`, `?fn=find`,
`?fn=count`, a locator with a wildcard, or one that ends in `/`, which
the store reads as `?fn=ls`) has to name its space in full, slash
included, before anything else. `…/b3nd-learn/abc/notes?fn=find`
is served. `…/b3nd-learn/?fn=find` and `…/b3nd-learn/ab?fn=find` are
`400`: the store matches a listing prefix as a string, so the second
would reach every space whose name starts with `ab`. An `observe`
pattern with a wildcard follows the same rule, because it also answers
with other callers' URIs.

A `receive` body larger than the largest batch the caps allow
(`B3ND_MAX_BATCH` payloads of `B3ND_MAX_PAYLOAD_BYTES` each, plus their
length prefixes) answers `413`, and the node never holds more of a body
than that. It applies once `B3ND_MAX_PAYLOAD_BYTES` is set; without
`B3ND_MAX_BATCH` the batch is taken as 1,024, the most the wire carries.

`status()` says all of it. `resources` lists each prefix as a pattern
(`mutable://open/learn/**`) in place of `**`, and `details` carries
the limits that are set and a description of the image:

```json
"details": {
  "limits": {
    "payloadBytes": 16384,
    "batch": 64,
    "locatorsPerRead": 64,
    "outputs": 5000,
    "expiresAfterSeconds": 86400
  },
  "profile": {
    "name": "cf.demo.b3nd.open",
    "implementation": "the b3nd reference stack: b3nd-core, b3nd-move, b3nd-save",
    "runtime": "Cloudflare Workers",
    "store": "Durable Object SQLite",
    "source": "https://github.com/bandeira-tech/b3nd-free/tree/chore/bump-to-current-releases/src/cloudflare",
    "observe": true
  }
}
```

### Only the HTTP binding is served

In open mode the node answers `GET /api/v1/status` and `POST` on
`/api/v1/receive`, `/api/v1/read` and `/api/v1/observe`. The WebSocket,
MCP and content routes answer `404`, from the Durable Object, so through
either Worker. They reach the same Rig with their own payload shapes and
with no rate limit on a message sent over an open socket, and the bounds
above are defined for the four routes of the binding. A door they do not
cover would be a way around them.

### The output ceiling

The ceiling is decided inside the Durable Object, which runs one piece
of JavaScript at a time. For each output of a `receive` it looks the URI
up, counts the rows, and gives a new URI a place, without awaiting
anything in between; the place is held in memory until the store has
answered for that write, and held places count against the ceiling. So
two requests that arrive together at the last free place cannot both
take it, however the Rig and the store schedule the write itself. The
answer to a `receive` is given after the store has answered, not before.

The count is every output the Durable Object holds, including any
written before open mode was turned on.

### Expiry

`SqliteStore` keeps the outputs in one table and stamps each row with
`updated_at` on every write, to the second. Expiry uses that stamp and
nothing else: a Durable Object alarm deletes the rows written more than
`B3ND_TTL_SECONDS` ago, then sets itself for the moment the oldest
remaining row is due. No request is needed for an output to go.

- An output is kept for at least the TTL and removed within about a
  second after it. A `read` in that last second still finds it.
- The clock is the last write. Rewriting a URI keeps it alive.
- An output that expires sends no `observe` frame.
- Turning the TTL on for a node that already holds outputs removes every
  one older than the TTL, about a second after the first request that
  follows the deploy.

### Rate limit

When the HTTP Worker has a
[Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
named `RATE`, each `POST` to `/api/v1/receive` and `/api/v1/read` counts
against the caller's address (`CF-Connecting-IP`), and past the limit
the Worker answers `429` without waking the Durable Object. The binding
is used whenever it is present, with or without the settings above. It
needs wrangler 4.36.0 or later:

```toml
[[ratelimits]]
name = "RATE"
namespace_id = "1001"   # any positive integer, as a string, unused on the account

  [ratelimits.simple]
  limit = 120
  period = 60           # 10 or 60 seconds
```

Cloudflare counts per location and approximately, so this is a brake, not
an exact quota. Callers behind one address share one allowance.

### What open mode does not bound

- **Who reads and writes.** There is no authentication. Whoever knows a
  space's address can read it and overwrite it; the name of the space is
  all that keeps two callers apart.
- **`observe`.** A subscription is checked against the prefixes and the
  locator cap, and then stays open for as long as the caller holds it.
  Subscriptions are not counted and not rate limited.
- **URI length.** A stored row is its URI plus its payload, so the node
  holds at most `B3ND_MAX_OUTPUTS` times (`B3ND_MAX_PAYLOAD_BYTES` plus
  the longest URI a request line can carry).
- **Outputs outside the prefixes.** Narrowing `B3ND_OPEN_PREFIXES` on a
  node that already holds outputs does not remove them. They can no
  longer be read or rewritten, they count against the ceiling, and they
  go only when a TTL takes them.
- **The store's listing gaps** above. A listing prefix still fails near
  50 bytes and still ignores ASCII case.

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
src/cloudflare/                  (within the b3nd-free repo)
├── package.json                 # JSR @jsr/* shim
├── wrangler.toml                # cf-demo-b3nd (HTTP worker, owns B3ndDo)
├── wrangler.content.toml        # cf-demo-b3nd-content (cross-script DO)
├── wrangler.open.example.toml   # an open node, every setting filled in
├── tsconfig.json
└── src/
    ├── durable-object.ts        # B3ndDo class — Rig + SqliteStore + wsApi
    ├── open-node.ts             # open mode: the guard in front of the Rig
    ├── http-worker.ts           # entry for cf-demo-b3nd
    ├── content-worker.ts        # entry for cf-demo-b3nd-content
    └── lib/forward.ts           # shared CORS + DO forwarder + rate limit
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

## Related

- [`@bandeira-tech/b3nd-core`](https://jsr.io/@bandeira-tech/b3nd-core) — Rig, identity, routing primitives
- [`@bandeira-tech/b3nd-move`](https://jsr.io/@bandeira-tech/b3nd-move) — HTTP/WS/MCP transports
- [`@bandeira-tech/b3nd-save`](https://jsr.io/@bandeira-tech/b3nd-save) — pluggable stores (memory, SQLite, Postgres, …)

## License

MIT. See [LICENSE](../../LICENSE).
