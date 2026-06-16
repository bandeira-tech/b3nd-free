# Deployment playbook — vercel image

Setup is more involved than the cloudflare image because the store
lives outside the compute layer. Steps:

1. Provision a free Neon project.
2. Set `DATABASE_URL` on the Vercel project (and `.env.local` for
   `vercel dev`).
3. `vercel --prod`.

## One-time: Neon

Free tier: 0.5 GB storage, one project. Suspends after ~5 min idle —
first request after suspend incurs a wake-up of ~500ms–1s.

1. Create a project at https://console.neon.tech.
2. Copy the connection string from the dashboard. It looks like:
   ```
   postgres://<user>:<pwd>@<host>.neon.tech/<db>?sslmode=require
   ```
3. The `b3nd_BYTES_data` table is auto-provisioned on the first
   request after each cold start (`CREATE TABLE IF NOT EXISTS`). No
   migrations needed.

## One-time: Vercel

```sh
cd ~/ws/b3nd-free/src/vercel
npm install
npx vercel link              # first time — pick a project
npx vercel env add DATABASE_URL production
# paste the Neon connection string when prompted
npx vercel env add DATABASE_URL preview        # optional
npx vercel env add DATABASE_URL development    # optional
```

For local dev, mirror it locally:

```sh
echo "DATABASE_URL=postgres://...neon.tech/...?sslmode=require" > .env.local
```

## Deploy

```sh
cd ~/ws/b3nd-free/src/vercel
npm install
npm run typecheck
npm run deploy               # vercel --prod
```

Smoke (after deploy, `<your-app>` is whatever Vercel assigns):

```sh
curl -sS https://<your-app>.vercel.app/api/v1/status
curl -X POST --data-binary "hi" \
  "https://<your-app>.vercel.app/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"
curl "https://<your-app>.vercel.app/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"
# → "hi"
```

## Bump + redeploy (lib upgrade)

```sh
cd ~/ws/b3nd-free/src/vercel
# 1. bump exact versions in package.json
npm install
npm run typecheck
npm run deploy
```

The JSR caching caveat from the cloudflare image applies here too —
see [../cloudflare/DEPLOY.md](../cloudflare/DEPLOY.md#library-release-b3nd-core--b3nd-move--b3nd-save)
for the full story (CF-edge `s-maxage=86400` on the encoded URL form,
exact-version pin workaround).

## Local dev

```sh
npm run dev      # vercel dev — both functions on :3000
```

`vercel dev` reads `.env.local`. Reset the DB between runs by
truncating the b3nd table from the Neon SQL editor:

```sql
TRUNCATE TABLE b3nd_BYTES_data;
```

## Tradeoffs vs the cloudflare image

| Concern         | cloudflare                          | vercel                                  |
|-----------------|-------------------------------------|-----------------------------------------|
| Storage         | DO SQLite (per-instance)            | Neon Postgres (external, shared)        |
| State lifetime  | DO singleton, always-on             | Per-isolate cache, shared via Postgres  |
| WebSocket       | Yes (`/api/v1/ws`)                  | No — NDJSON observe substitute          |
| Cold start      | ~10ms                               | ~50–100ms warm, ~500ms+ if Neon paused |
| Free-tier cap   | 100k DO requests/day, 1 GB SQLite   | 100 GB-h Edge, 1 M req, 0.5 GB DB       |

## Rolling back

Vercel keeps deployment history. Dashboard → Deployments → "Promote
to Production" on a previous build, or:

```sh
npx vercel rollback <deployment-url>
```

DB state is unaffected by a code rollback — only the function bundle
is restored. To wipe DB state, `TRUNCATE` the `b3nd_*_data` table(s).
