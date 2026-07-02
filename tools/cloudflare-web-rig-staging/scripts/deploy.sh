#!/usr/bin/env bash
# Build + deploy the staging mirror to Cloudflare Pages.
#
# The env-injected CLOUDFLARE_API_TOKEN doesn't have the right scopes,
# so we unset it before every wrangler call and rely on `wrangler
# login` (OAuth) state from ~/.config/.wrangler.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
STAGING_DIR="$(cd "$HERE/.." && pwd)"
WEB_RIG_DIR="$(cd "$STAGING_DIR/../../../b3nd-web-rig" && pwd)"

bash "$HERE/build.sh"

echo "[deploy] pushing to Pages project b3nd-web-rig-staging"
cd "$STAGING_DIR"
env -u CLOUDFLARE_API_TOKEN npx wrangler@latest pages deploy \
  "$WEB_RIG_DIR/dist" \
  --project-name b3nd-web-rig-staging \
  --branch main \
  --commit-dirty=true
