#!/usr/bin/env bash
# Build the sibling b3nd-web-rig repo with the staging instances.json
# patched into public/ before the build, restored after.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
STAGING_DIR="$(cd "$HERE/.." && pwd)"
WEB_RIG_DIR="$(cd "$STAGING_DIR/../../../b3nd-web-rig" && pwd)"

if [[ ! -d "$WEB_RIG_DIR" ]]; then
  echo "expected sibling repo at $WEB_RIG_DIR — clone b3nd-web-rig there first." >&2
  exit 1
fi

ORIG="$WEB_RIG_DIR/public/instances.json"
BACKUP="$WEB_RIG_DIR/public/instances.json.prod.bak"
STAGING="$STAGING_DIR/instances.json"

trap 'if [[ -f "$BACKUP" ]]; then mv -f "$BACKUP" "$ORIG"; fi' EXIT

echo "[build] swapping in staging instances.json"
cp -f "$ORIG" "$BACKUP"
cp -f "$STAGING" "$ORIG"

echo "[build] installing deps + building"
( cd "$WEB_RIG_DIR" && npm ci && npm run build )

echo "[build] dist/ ready at $WEB_RIG_DIR/dist"
