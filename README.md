# b3nd-free

Free-tier deployable [B3nd](https://jsr.io/@bandeira-tech) node
images. Each folder under `src/` is one fully-wired b3nd node packaged
for one free-tier hosting target — same Rig, same b3nd-move
transports, different compute + storage substrate.

## Images

| Image                          | Compute               | Storage          | WebSocket | Notes                                  |
|--------------------------------|-----------------------|------------------|-----------|----------------------------------------|
| [`src/cloudflare`](./src/cloudflare) | Workers + DO     | DO SQLite        | ✓         | Two Workers sharing one DO singleton   |
| [`src/vercel`](./src/vercel)         | Edge Functions   | Neon Postgres    | ✗         | Two functions over one external DB     |

Each image is an independent npm project — `cd src/<image>` and follow
its README + DEPLOY playbook.

## Deploy tooling

`tools/` holds deploy tooling that is **not** a node image:

| Tool                                                            | Purpose                                          |
|-----------------------------------------------------------------|--------------------------------------------------|
| [`tools/cloudflare-web-rig-staging`](./tools/cloudflare-web-rig-staging) | Cloudflare Pages deploy shim for the sibling `b3nd-web-rig` UI repo. Staging mirror (`b3nd-web-rig-staging.pages.dev`). Builds from `~/ws/b3nd-web-rig` — not self-contained from a fresh clone. Cross-repo consolidation (move it into `b3nd-web-rig/`) is an open decision. |

## What "image" means

A b3nd node is composed of three pluggable layers:

1. **Compute** — the runtime that hosts the `Rig` and serves HTTP/WS/MCP.
2. **Storage** — the `EntityStore` implementation behind a `SaveClient`.
3. **Transport** — HTTP/WS/MCP handlers from `b3nd-move`.

The transports are identical across images (they're just b3nd-move
handlers). Only the compute + storage pair changes. A new image is
typically ~5 files: a thin entry per surface, a `lib/rig.ts` that
wires the store, and a deploy config for the target platform.

## Adding an image

```
src/<name>/
├── package.json                # name: b3nd-free-<name>
├── tsconfig.json
├── README.md                   # what + how + tradeoffs
├── DEPLOY.md                   # platform-specific playbook
├── <platform deploy config>    # wrangler.toml / vercel.json / ...
└── <platform entry layout>     # api/, src/, functions/, ...
```

Reuse the same JSR deps (`b3nd-core`, `b3nd-move`, `b3nd-save`) — the
shim install via `.npmrc → @jsr:registry=https://npm.jsr.io` is the
same in every image.

## Related

- [`@bandeira-tech/b3nd-core`](https://jsr.io/@bandeira-tech/b3nd-core) — Rig, identity, routing primitives
- [`@bandeira-tech/b3nd-move`](https://jsr.io/@bandeira-tech/b3nd-move) — HTTP/WS/MCP transports
- [`@bandeira-tech/b3nd-save`](https://jsr.io/@bandeira-tech/b3nd-save) — pluggable stores (memory, SQLite, Postgres, …)

## License

MIT. See [LICENSE](./LICENSE).
