#!/usr/bin/env bash
# Build + deploy the staging mirror to Cloudflare Pages.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
STAGING_DIR="$(cd "$HERE/.." && pwd)"
WEB_RIG_DIR="$(cd "$STAGING_DIR/../../../b3nd-web-rig" && pwd)"

bash "$HERE/build.sh"

echo "[deploy] pushing to Pages project b3nd-web-rig-staging"
cd "$STAGING_DIR"
npx wrangler@latest pages deploy \
  "$WEB_RIG_DIR/dist" \
  --project-name b3nd-web-rig-staging \
  --branch main \
  --commit-dirty=true
