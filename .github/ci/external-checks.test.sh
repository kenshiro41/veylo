#!/usr/bin/env bash
set -euo pipefail
runner="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/external-checks.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cd "$tmp"
git init -q
git config user.name CI
git config user.email ci@example.invalid
git config commit.gpgsign false
git commit --allow-empty -qm initial
sha=$(git rev-parse HEAD)
mkdir bin
export LOG="$tmp/commands"
export PATH="$tmp/bin:$PATH"
cat >bin/bun <<'STUB'
#!/usr/bin/env bash
printf '|%s\n' "$*" >> "$LOG"
[[ "${FAIL_COMMAND:-}" != "$*" ]]
STUB
cat >bin/sudo <<'STUB'
#!/usr/bin/env bash
printf 'sudo %s\n' "$*" >> "$LOG"
STUB
chmod +x bin/*
run() {
  : > "$LOG"
  bash "$runner" circleci "$sha" "$1"
}
expect() {
  grep -Fq -- "$1" "$LOG"
}
absent() {
  ! grep -Fq -- "$1" "$LOG"
}
run e2e
expect 'playwright test --project=e2e'
absent '--project=accessibility'
absent 'sudo '
run a11y
expect 'playwright test --project=accessibility'
absent '--project=e2e'
absent 'run build'
run e2e,a11y
expect 'playwright test --project=e2e --project=accessibility'
[[ "$(grep -Fc 'playwright test' "$LOG")" == 1 ]]
run pwa,visual,preview
[[ "$(grep -Fc '|run build' "$LOG")" == 1 ]]
expect 'run test:preview --project=pwa --project=visual --project=production --update-snapshots=none'
expect 'run cf deploy --dry-run'
if bash "$runner" circleci "$sha" unknown; then exit 1; fi
if bash "$runner" circleci 0000000000000000000000000000000000000000 e2e; then exit 1; fi
: > "$LOG"
if FAIL_COMMAND='run build' bash "$runner" circleci "$sha" pwa,preview; then exit 1; fi
absent 'playwright test'
absent 'run test:preview'
absent 'run cf deploy'
grep -Fq '"exit_code":1,"last_stage":"build"' .external-ci-artifacts/summary.json
run e2e
absent 'storybook'
: > "$LOG"
bash "$runner" storybook "$sha" storybook
expect 'run build:storybook'
expect 'run test:storybook'
absent 'playwright test'
absent 'run test:preview'
absent 'sudo '
if bash "$runner" circleci "$sha" storybook; then exit 1; fi
if bash "$runner" storybook "$sha" e2e; then exit 1; fi
# Analysis-only changes need neither a browser nor coverage/mutation.
: > "$LOG"
bash "$runner" semaphore "$sha" code_analysis
expect 'run check:unused'
expect 'run check:duplicates:tests'
absent 'install --with-deps'
absent 'run test:coverage'
: > "$LOG"
bash "$runner" semaphore "$sha" coverage,mutation
expect 'run test:coverage'
expect 'run test:mutation:targets'
absent 'run perf'
if FAIL_COMMAND='run test:coverage' bash "$runner" semaphore "$sha" coverage,mutation; then exit 1; fi
grep -Fq '"exit_code":1,"last_stage":"coverage"' .external-ci-artifacts/summary.json
if bash "$runner" semaphore "$sha" e2e; then exit 1; fi
echo "External check selection passed"


