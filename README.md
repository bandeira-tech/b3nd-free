# cf.demo.b3nd

A deployable B3nd HTTP API node. First image in a (growing) set of deployable
b3nd setups — this one targets Cloudflare Workers.

## What it is

- **One Rig**, `["**"]` patterns on `receive` / `read` / `observe` — the
  rig-level "accept everything".
- **MemoryStore** (b3nd-save) with `BYTES_ENTITY` and `mapToBytes` — accepts
  any payload as opaque bytes.
- **httpApi** (b3nd-move) bound to the worker `fetch` handler.
- **JSON line logging** wrapping every request/response.

State lives in the isolate's heap. Cold starts wipe it. This is a demo image,
not a durable node.

## Layout

```
cf.demo.b3nd/
├── package.json       # file:../b3nd-{core,move,save}/npm dependencies
├── wrangler.toml      # CF Worker config
├── tsconfig.json
└── src/worker.ts      # rig wiring + fetch handler
```

## Run locally

```sh
npm install
npm run dev
```

Then:

```sh
curl http://localhost:8787/api/v1/status
```

## Deploy

```sh
npm run deploy
npm run tail   # stream the JSON logs
```

## HTTP surface

Exposed by `httpApi` (see `@bandeira-tech/b3nd-move/http/service`):

| Method | Path                  | Purpose                              |
| ------ | --------------------- | ------------------------------------ |
| `GET`  | `/api/v1/status`      | rig status                           |
| `POST` | `/api/v1/receive`     | write payloads (URIs via `?u=<b64>`) |
| `POST` | `/api/v1/read`        | batch read                           |
| `POST` | `/api/v1/observe`     | NDJSON observe stream                |

URI lists travel in `?u=<urlsafe-b64>`; payloads travel as the body framed by
the `bytes-list` codec.

## Sibling images

This folder is one image. Future images live next to it as their own folders
(e.g. `fly.api.b3nd`, `aws.lambda.b3nd`) sharing the same wiring approach
with different transport hosts and backends.
