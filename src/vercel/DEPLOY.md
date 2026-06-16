# Deployment playbook — vercel image

The store lives outside the compute layer (Neon Postgres), so setup
has more pieces than the cloudflare image. The fast path is scripted
end-to-end — manual CLI flow lives further down as a fallback.

## Scripted path (recommended)

One-time: fetch two API tokens, drop them in `.env.local`.

- **Vercel token** — Vercel dashboard → Account settings → Tokens
- **Neon API key** — Neon console → Account settings → API keys
  *(skip this if you already have a connection string)*

```sh
cd ~/ws/b3nd-free/src/vercel
cat > .env.local <<EOF
VERCEL_TOKEN=...
NEON_API_KEY=...
# OR, if you already provisioned a Neon project manually:
# NEON_CS=postgres://...neon.tech/...?sslmode=require
EOF
```

Then:

```sh
npm install
npm run provision           # create Vercel project, set env, write .vercel/
npm run provision:deploy    # same + vercel --prod in one shot
```

`provision.sh` is idempotent — rerun-safe. It will:

1. Reuse `$NEON_CS` if set, otherwise create-or-find a Neon project
   named `b3nd-free` via `$NEON_API_KEY` and fetch its pooled
   connection URI.
2. Get-or-create a Vercel project named `b3nd-free-vercel`.
3. Write `.vercel/project.json` so `vercel --prod` runs without
   prompts.
4. Upsert `DATABASE_URL` on production / preview / development.

Overrides: `PROJECT_NAME`, `NEON_PROJECT_NAME`, `NEON_REGION` (default
`aws-us-east-1`) via env.

Smoke (after `--deploy`, Vercel prints the URL):

```sh
curl -sS https://<your-app>.vercel.app/api/v1/status
curl -X POST --data-binary "hi" \
  "https://<your-app>.vercel.app/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"
curl "https://<your-app>.vercel.app/api/v1/content/bytes%3A%2F%2Fdemo%2Fhi"
# → "hi"
```

Teardown (deletes the Vercel project + removes `.vercel/`; Neon
project is left alone, delete from the console if you provisioned it):

```sh
npm run teardown
```

## Manual path (fallback if scripts break)

Free Neon tier: 0.5 GB storage, one project. Suspends after ~5 min
idle — first request after suspend incurs a wake-up of ~500ms–1s.

1. Create a project at https://console.neon.tech.
2. Copy the connection string. Looks like
   `postgres://<user>:<pwd>@<host>.neon.tech/<db>?sslmode=require`.
3. The `b3nd_BYTES_data` table is auto-provisioned on the first
   request after each cold start (`CREATE TABLE IF NOT EXISTS`).

```sh
cd ~/ws/b3nd-free/src/vercel
npm install
npx vercel link              # first time — pick a project
npx vercel env add DATABASE_URL production
# paste the Neon connection string when prompted
npx vercel env add DATABASE_URL preview        # optional
npx vercel env add DATABASE_URL development    # optional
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

| Concern         | cloudflare                          | vercel                                   |
|-----------------|-------------------------------------|------------------------------------------|
| Runtime         | Workers (V8 isolate)                | Node serverless (Vercel Edge rejects     |
|                 |                                     | the JSR shim + MCP SDK module graph)     |
| Storage         | DO SQLite (per-instance)            | Neon Postgres (external, shared)         |
| State lifetime  | DO singleton, always-on             | Per-isolate cache, shared via Postgres   |
| WebSocket       | Yes (`/api/v1/ws`)                  | No — NDJSON observe substitute           |
| MCP             | Yes (`/api/v1/mcp`)                 | No — 404'd                               |
| Cold start      | ~10ms                               | ~200–500ms warm, ~1–2s on Neon resume    |
| Free-tier cap   | 100k DO requests/day, 1 GB SQLite   | 100 GB-h compute, 1 M req, 0.5 GB DB     |

## Rolling back

Vercel keeps deployment history. Dashboard → Deployments → "Promote
to Production" on a previous build, or:

```sh
npx vercel rollback <deployment-url>
```

DB state is unaffected by a code rollback — only the function bundle
is restored. To wipe DB state, `TRUNCATE` the `b3nd_*_data` table(s).
