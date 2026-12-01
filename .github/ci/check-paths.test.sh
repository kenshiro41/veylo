#!/usr/bin/env bash
set -euo pipefail
detector="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/check-paths.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
cd "$root"
git init -q
git config user.name CI
git config user.email ci@example.invalid
git config commit.gpgsign false
mkdir -p apps/api/src docs
echo old > apps/api/src/index.ts
echo old > docs/guide.md
git add .
git commit -qm initial
base=$(git rev-parse HEAD)

expect() {
  local output=$1 key=$2 value=$3
  if ! grep -Fxq "$key=$value" <<< "$output"; then
    printf 'Expected %s=%s; got:\n%s\n' "$key" "$value" "$output" >&2
    exit 1
  fi
}

compare() {
  git add -A
  git commit -qm change
  head=$(git rev-parse HEAD)
  git checkout -q --detach "$base"
  git merge -q --no-ff --no-edit "$head"
  output=$(GITHUB_RUN_ATTEMPT=1 bash "$detector" "$base" "$head")
}

reset_case() {
  git checkout -q --detach "$base"
}

check_path() {
  local path=$1 expected_static=$2 expected_runtime=$3 expected_deploy=$4
  reset_case
  mkdir -p "$(dirname "$path")"
  echo changed > "$path"
  compare
  expect "$output" static "$expected_static"
  expect "$output" runtime "$expected_runtime"
  expect "$output" deploy "$expected_deploy"
}

check_path docs/guide.md false false false
expect "$output" dependencies false
expect "$output" workflows false
expect "$output" performance false
for path in apps/api/src/index.ts apps/web/src/example.test.ts \
  packages/db/migrations/001.sql apps/web/wrangler.prod.jsonc \
  scripts/deploy-config.ts .oxlintrc.json tests/fixtures/example.ts \
  scripts/security-audit.test.ts scripts/worker-runtime.test.ts unknown.config; do
  check_path "$path" true true true
done
check_path scripts/deploy.test.ts true false true
check_path scripts/performance/report.test.ts true false false
expect "$output" performance true
check_path package.json true true true
expect "$output" dependencies true
expect "$output" performance true
check_path .github/ci/check-paths.sh true true true
expect "$output" workflows true

reset_case
git mv apps/api/src/index.ts docs/moved.md
compare
expect "$output" runtime true
reset_case
git rm -q apps/api/src/index.ts
compare
expect "$output" runtime true

# Comparison failure and explicit reruns must enable every check.
for output in "$(GITHUB_RUN_ATTEMPT=1 bash "$detector" invalid "$head")" \
  "$(GITHUB_RUN_ATTEMPT=2 bash "$detector" "$base" "$head")"; do
  for key in static runtime deploy performance dependencies workflows; do
    expect "$output" "$key" true
  done
done
echo "CI path selection passed"
