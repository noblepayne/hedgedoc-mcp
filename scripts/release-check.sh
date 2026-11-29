#!/usr/bin/env bash
# Release gate. Fails closed. Run in the public tree before tagging.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "RELEASE CHECK FAIL: $*" >&2; exit 1; }

V=$(node -p "require('./package.json').version")
echo "== release candidate v$V"

echo "== version parity"
node test/version-check.mjs || fail "version parity"

echo "== clean, fully tracked tree"
if [[ -n "$(git status --porcelain --untracked-files=all)" ]]; then
  git status --short >&2
  fail "dirty tree; stage or commit everything first"
fi

echo "== no existing tag"
git rev-parse "v$V" >/dev/null 2>&1 && fail "tag v$V already exists"

echo "== compile"
npm run build || fail "compile"

echo "== focused and property gates"
node test/error-shape.mjs || fail "error-shape"
node test/dry-run-default.mjs || fail "dry-run-default"
node test/arg-validation.mjs || fail "arg-validation"
node test/reconnect.mjs || fail "reconnect"
node test/worker-diagnostics.mjs || fail "worker-diagnostics"
npm run test:pbt || fail "property tests"

echo "== live dev gate"
BASE=${HEDGEDOC_URL:-http://127.0.0.1:3000}
curl -sf "$BASE/status" >/dev/null || fail "dev box not answering at $BASE"
HEDGEDOC_URL="$BASE" ./scripts/e2e.sh || fail "e2e"
HEDGEDOC_DEV=1 HEDGEDOC_URL="$BASE" npm run test:reconnect-live || fail "live reconnect"

echo "== nix gate"
nix flake check --builders '' || fail "nix flake check"

echo "OK to push main and tag v$V"
