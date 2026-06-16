#!/usr/bin/env bash
# scripts/teardown.sh — undo provision.sh.
#
# Deletes the Vercel project (by name) and removes .vercel/.
# The Neon project is left alone — delete it manually from
# https://console.neon.tech if you provisioned it via this script.
#
# Usage:
#   bash scripts/teardown.sh           # prompts for confirmation
#   bash scripts/teardown.sh --yes     # skip the prompt

set -euo pipefail
cd "$(dirname "$0")/.."

if [[ -f .env.local ]]; then
  set -a
  # shellcheck disable=SC1091
  source .env.local
  set +a
fi

ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --help|-h) sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

PROJECT_NAME="${PROJECT_NAME:-b3nd-free-vercel}"
[[ -n "${VERCEL_TOKEN:-}" ]] || { echo "missing VERCEL_TOKEN in .env.local" >&2; exit 1; }

if [[ "$ASSUME_YES" == "0" ]]; then
  read -r -p "delete Vercel project '$PROJECT_NAME'? [y/N] " ans
  [[ "$ans" == "y" || "$ans" == "Y" ]] || { echo "aborted"; exit 0; }
fi

RES=$(curl -sS -o /dev/null -w '%{http_code}' \
  -X DELETE "https://api.vercel.com/v9/projects/$PROJECT_NAME" \
  -H "Authorization: Bearer $VERCEL_TOKEN")
case "$RES" in
  204|200) echo "→ Vercel project '$PROJECT_NAME'  ✓ deleted" ;;
  404)     echo "→ Vercel project '$PROJECT_NAME'  ✓ already gone" ;;
  *)       echo "Vercel delete returned HTTP $RES" >&2; exit 1 ;;
esac

rm -rf .vercel
echo "→ .vercel/                        ✓ removed"
echo "  Neon project not touched — delete from https://console.neon.tech if needed."
