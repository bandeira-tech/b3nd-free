# b3nd-web-rig — staging mirror

> **Note:** This is deploy tooling for the sibling `b3nd-web-rig` repo —
> it is **not** a b3nd node image. It lives under `tools/` (not `src/`)
> because it has no Rig, no store, and no transports. It only works from
> a machine that has `~/ws/b3nd-web-rig` checked out alongside this repo.
> Folding it into `b3nd-web-rig/` proper is the natural long-term home,
> but that is a cross-repo decision left open.

A second Cloudflare Pages deploy of [b3nd-web-rig](https://github.com/bandeira-tech/b3nd-web-rig)
so we can validate changes against a public URL before promoting to the
production Pages project.

The dist itself is built from the sibling repo at
`~/ws/b3nd-web-rig`. This directory holds the *staging-specific* bits:

- `instances.json` — defaults to the in-memory backend (a pure sandbox)
  but lists the existing vercel + cloudflare backends as switchable
  choices.
- `wrangler.toml` — Pages project name (`b3nd-web-rig-staging`).
- `scripts/build.sh` — swaps our `instances.json` into the sibling
  `public/`, runs `npm ci && npm run build`, restores the original on
  exit.
- `scripts/deploy.sh` — calls `build.sh` then `wrangler pages deploy`
  with `CLOUDFLARE_API_TOKEN` unset (OAuth login is required, the
  env-injected token lacks the right scopes).

## Deploy

```sh
cd ~/ws/b3nd-free/tools/cloudflare-web-rig-staging
# one-time per machine: log in via browser (token is too narrow)
env -u CLOUDFLARE_API_TOKEN npx wrangler@latest login
npm run deploy
```

Output: a `https://b3nd-web-rig-staging.pages.dev` URL (plus a per-commit
preview URL).

## What goes where

| File                              | Purpose                                          |
|-----------------------------------|--------------------------------------------------|
| `instances.json`                  | Backends shown to the user; staging defaults     |
| `wrangler.toml`                   | Pages project name                               |
| `scripts/build.sh`                | Build dist with staging instances.json patched   |
| `scripts/deploy.sh`               | `build.sh` + `wrangler pages deploy`             |

## Why not just point the existing project at a `staging` branch?

The existing `b3nd-web-rig` Pages project is wired to the prod
`instances.json` and one production URL. A separate project keeps the
staging URL stable (`b3nd-web-rig-staging.pages.dev`) and isolates any
config experiments from real users.
