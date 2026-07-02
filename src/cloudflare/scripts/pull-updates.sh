#!/usr/bin/env bash
# scripts/pull-updates.sh
#
# Polls JSR for the latest versions of b3nd-{core,move,save}, bumps
# package.json to the exact published version when newer, runs
# install + typecheck, and optionally deploys both Workers.
#
# Why exact-version pins: the JSR npm-shim sits behind Cloudflare with
# `s-maxage=86400` on the encoded URL form that npm uses; a caret range
# (`^0.8.0`) can ETARGET-fail for up to a day after publish. Exact
# version (`"0.8.1"`) bypasses the stale manifest. See DEPLOY.md.
#
# Usage:
#   bash scripts/pull-updates.sh             # bump + typecheck only
#   bash scripts/pull-updates.sh --deploy    # bump + typecheck + deploy
#   bash scripts/pull-updates.sh --commit    # also git commit (skip if clean)
#   bash scripts/pull-updates.sh --deploy --commit --push

set -euo pipefail
cd "$(dirname "$0")/.."

DEPLOY=0
COMMIT=0
PUSH=0
for arg in "$@"; do
  case "$arg" in
    --deploy) DEPLOY=1 ;;
    --commit) COMMIT=1 ;;
    --push)   PUSH=1 ;;
    --help|-h) sed -n '/^# Usage:/,/^$/p' "$0" | sed 's/^# \{0,1\}//' ; exit 0 ;;
    *) echo "unknown arg: $arg" >&2 ; exit 2 ;;
  esac
done

# Map JSR-shim npm name → JSR slug for metadata lookup.
declare -A LIBS=(
  ["@jsr/bandeira-tech__b3nd-core"]="@bandeira-tech/b3nd-core"
  ["@jsr/bandeira-tech__b3nd-move"]="@bandeira-tech/b3nd-move"
  ["@jsr/bandeira-tech__b3nd-save"]="@bandeira-tech/b3nd-save"
)

latest_jsr() {
  local slug="$1"
  curl -fsS "https://jsr.io/${slug}/meta.json" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)["latest"])'
}

# Compare two semver strings; print 1 if $1 > $2, 0 otherwise.
# Accepts "x.y.z" optionally prefixed with ^/~ AND tarball URLs like
# "https://npm.jsr.io/~/11/@jsr/<pkg>/0.8.1.tgz" (workaround when the
# CF-edge-cached manifest forces a tarball-URL pin).
semver_gt() {
  python3 - "$1" "$2" <<'PY'
import sys, re
def parse(v):
  m = re.search(r'(\d+)\.(\d+)\.(\d+)', v)  # last semver-like substring
  return tuple(int(x) for x in m.groups()) if m else (0, 0, 0)
print(1 if parse(sys.argv[1]) > parse(sys.argv[2]) else 0)
PY
}

current_pkg() {
  local key="$1"
  python3 -c "
import json
with open('package.json') as f:
  d = json.load(f)
print(d['dependencies'].get('$key',''))
"
}

bump_pkg() {
  local key="$1" version="$2"
  python3 -c "
import json
with open('package.json') as f: d = json.load(f)
d['dependencies']['$key'] = '$version'
# Keep an overrides entry pinned too if it exists (b3nd-core).
if 'overrides' in d and '$key' in d['overrides']:
  d['overrides']['$key'] = '$version'
with open('package.json','w') as f:
  json.dump(d, f, indent=2)
  f.write('\n')
"
}

needs_install=0
echo "→ checking JSR for the latest versions"
for key in "${!LIBS[@]}"; do
  slug="${LIBS[$key]}"
  cur="$(current_pkg "$key")"
  latest="$(latest_jsr "$slug")"
  cmp="$(semver_gt "$latest" "$cur")"
  if [[ "$cmp" == "1" ]]; then
    printf "  %-40s %s  →  %s\n" "$key" "$cur" "$latest"
    bump_pkg "$key" "$latest"
    needs_install=1
  elif [[ "$cur" == "$latest" ]]; then
    printf "  %-40s %s  ✓\n" "$key" "$cur"
  else
    # Either we're already on the latest with a caret/tilde prefix
    # ($cur="^0.8.0", $latest="0.8.0") or JSR metadata is lagging
    # behind a recent publish. Either way, no bump.
    printf "  %-40s %s  ✓ (jsr reports %s)\n" "$key" "$cur" "$latest"
  fi
done

if [[ "$needs_install" == "0" ]]; then
  echo "→ already up to date — nothing to do"
  exit 0
fi

echo "→ npm install"
npm install --silent

echo "→ npm run typecheck"
npm run --silent typecheck

if [[ "$DEPLOY" == "1" ]]; then
  echo "→ npm run deploy (both Workers)"
  env -u CLOUDFLARE_API_TOKEN sh -c 'npm run deploy'
  # Run smoke test after deploy if BASE_URL is set.
  if [[ -n "${BASE_URL:-}" ]]; then
    echo "→ npm run smoke"
    npm run smoke
  else
    echo "→ skipping smoke (BASE_URL not set; run: BASE_URL=https://<worker> npm run smoke)"
  fi
fi

if [[ "$COMMIT" == "1" ]]; then
  if git diff --quiet package.json package-lock.json 2>/dev/null; then
    echo "→ nothing to commit"
  else
    msg="chore: pull updates from JSR"
    for key in "${!LIBS[@]}"; do
      v=$(current_pkg "$key")
      short="${key#@jsr/bandeira-tech__}"
      msg+=$'\n'"  - $short → $v"
    done
    git add package.json package-lock.json
    git commit -m "$msg" -m "Co-Authored-By: Claude Opus 4.7 <noreply@anthropic.com>" >/dev/null
    echo "→ committed: $(git log --oneline -1)"
    if [[ "$PUSH" == "1" ]]; then
      git push origin HEAD
      echo "→ pushed"
    fi
  fi
fi

echo "✓ done"
