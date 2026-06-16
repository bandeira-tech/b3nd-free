#!/usr/bin/env bash
# scripts/provision.sh — get this image deployable in one shot.
#
# Reads .env.local for credentials and provisions:
#   1. Neon Postgres connection (reuses $NEON_CS if set, else creates a
#      free project via $NEON_API_KEY)
#   2. Vercel project (get-or-create by name; idempotent)
#   3. Writes .vercel/project.json so `vercel --prod` is non-interactive
#   4. Upserts DATABASE_URL env on production/preview/development
#   5. Optionally deploys (--deploy)
#
# Idempotent: rerun-safe. Re-running with a new $NEON_CS rotates the
# env. Re-running unchanged is a no-op (everything resolves to "exists").
#
# Usage:
#   bash scripts/provision.sh                   # provision only
#   bash scripts/provision.sh --deploy          # provision + vercel --prod
#
# Env overrides:
#   PROJECT_NAME            (default: b3nd-free-vercel)
#   NEON_PROJECT_NAME       (default: b3nd-free)         used only if creating
#   NEON_REGION             (default: aws-us-east-1)      used only if creating

set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env.local ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env.local
  set +a
fi

DEPLOY=0
for arg in "$@"; do
  case "$arg" in
    --deploy) DEPLOY=1 ;;
    --help|-h) sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

PROJECT_NAME="${PROJECT_NAME:-b3nd-free-vercel}"
NEON_PROJECT_NAME="${NEON_PROJECT_NAME:-b3nd-free}"
NEON_REGION="${NEON_REGION:-aws-us-east-1}"

command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
command -v curl >/dev/null || { echo "curl is required" >&2; exit 1; }
[[ -n "${VERCEL_TOKEN:-}" ]] || { echo "missing VERCEL_TOKEN in .env.local" >&2; exit 1; }

# ── 1. Resolve database URL ──────────────────────────────────────────
if [[ -n "${NEON_CS:-}" ]]; then
  DB_URL="$NEON_CS"
  echo "→ Neon connection                 ✓ using NEON_CS from .env.local"
elif [[ -n "${NEON_API_KEY:-}" ]]; then
  echo "→ Neon project '$NEON_PROJECT_NAME' (region $NEON_REGION)"
  # Try to find an existing project with that name first.
  EXISTING=$(curl -fsS "https://console.neon.tech/api/v2/projects" \
    -H "Authorization: Bearer $NEON_API_KEY" \
    | jq --arg n "$NEON_PROJECT_NAME" '.projects[] | select(.name == $n) | .id' -r | head -1 || true)
  if [[ -n "$EXISTING" ]]; then
    echo "                                    ✓ exists  (project_id=$EXISTING)"
    NEON_PROJECT_ID="$EXISTING"
  else
    CREATE_RES=$(curl -fsS -X POST "https://console.neon.tech/api/v2/projects" \
      -H "Authorization: Bearer $NEON_API_KEY" \
      -H "Content-Type: application/json" \
      -d "$(jq -n --arg n "$NEON_PROJECT_NAME" --arg r "$NEON_REGION" \
        '{project:{name:$n,region_id:$r}}')")
    NEON_PROJECT_ID=$(echo "$CREATE_RES" | jq -r '.project.id')
    echo "                                    → created (project_id=$NEON_PROJECT_ID)"
  fi
  # Fetch a pooled connection URI (better for Edge / serverless).
  DB_URL=$(curl -fsS \
    "https://console.neon.tech/api/v2/projects/$NEON_PROJECT_ID/connection_uri?database_name=neondb&role_name=neondb_owner&pooled=true" \
    -H "Authorization: Bearer $NEON_API_KEY" | jq -r '.uri')
  if [[ -z "$DB_URL" || "$DB_URL" == "null" ]]; then
    echo "failed to fetch Neon connection URI" >&2; exit 1
  fi
  echo "→ Neon connection                 ✓ fetched (pooled)"
else
  echo "missing NEON_CS or NEON_API_KEY in .env.local" >&2; exit 1
fi

# ── 2. Vercel project: get-or-create ─────────────────────────────────
echo "→ Vercel project '$PROJECT_NAME'"
PROJECT_RES=$(curl -sS "https://api.vercel.com/v9/projects/$PROJECT_NAME" \
  -H "Authorization: Bearer $VERCEL_TOKEN")
if echo "$PROJECT_RES" | jq -e '.error' >/dev/null 2>&1; then
  ERR_CODE=$(echo "$PROJECT_RES" | jq -r '.error.code // ""')
  if [[ "$ERR_CODE" == "not_found" ]]; then
    PROJECT_RES=$(curl -fsS -X POST "https://api.vercel.com/v9/projects" \
      -H "Authorization: Bearer $VERCEL_TOKEN" \
      -H "Content-Type: application/json" \
      -d "$(jq -n --arg n "$PROJECT_NAME" '{name:$n,framework:null}')")
    echo "                                    → created"
  else
    echo "Vercel API error: $PROJECT_RES" >&2; exit 1
  fi
else
  echo "                                    ✓ exists"
fi
PROJECT_ID=$(echo "$PROJECT_RES" | jq -r '.id')
ACCOUNT_ID=$(echo "$PROJECT_RES" | jq -r '.accountId')

# ── 3. Write .vercel/project.json ────────────────────────────────────
mkdir -p .vercel
jq -n --arg p "$PROJECT_ID" --arg o "$ACCOUNT_ID" \
  '{projectId:$p,orgId:$o}' > .vercel/project.json
echo "→ .vercel/project.json            ✓ written"

# ── 4. Upsert DATABASE_URL on all targets ────────────────────────────
for TARGET in production preview development; do
  RES=$(curl -sS -X POST "https://api.vercel.com/v10/projects/$PROJECT_ID/env?upsert=true" \
    -H "Authorization: Bearer $VERCEL_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg v "$DB_URL" --arg t "$TARGET" '{
      type:"encrypted",key:"DATABASE_URL",value:$v,target:[$t]
    }')")
  if echo "$RES" | jq -e '.error' >/dev/null 2>&1; then
    echo "env DATABASE_URL ($TARGET) failed: $RES" >&2; exit 1
  fi
done
echo "→ env DATABASE_URL                ✓ upserted (production, preview, development)"

# ── 5. Optional deploy ───────────────────────────────────────────────
if [[ "$DEPLOY" == "1" ]]; then
  echo "→ deploy"
  npx --yes vercel --prod --yes --token "$VERCEL_TOKEN"
fi

echo "✓ done"
