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
printf '26.14.0\n' > .node-version
git add .node-version
git commit -qm initial
sha=$(git rev-parse HEAD)
mkdir bin
export LOG="$tmp/commands"
export PATH="$tmp/bin:$PATH"
cat >bin/bun <<'STUB'
#!/usr/bin/env bash
printf '|%s\n' "$*" >> "$LOG"
[[ "${FAIL_COMMAND:-}" != "$*" ]]
STUB
cat >bin/node <<'STUB'
#!/usr/bin/env bash
printf 'node %s\n' "$*" >> "$LOG"
printf 'v%s\n' "${NODE_TEST_VERSION:-26.14.0}"
STUB
cat >bin/curl <<'STUB'
#!/usr/bin/env bash
printf 'curl %s\n' "$*" >> "$LOG"
exit 1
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
absent 'node --version'
absent 'curl '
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
run e2e
absent 'storybook'
: > "$LOG"
bash "$runner" storybook "$sha" storybook
expect 'node --version'
absent 'curl '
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
expect 'node --version'
absent 'curl '
expect 'run check:unused'
expect 'run check:duplicates:tests'
absent 'install --with-deps'
absent 'run test:coverage'
: > "$LOG"
bash "$runner" semaphore "$sha" coverage,mutation
absent 'node --version'
absent 'curl '
expect 'run test:coverage'
expect 'run test:mutation:targets'
absent 'run perf'
# A mismatched runtime must not run Node-dependent checks if setup fails.
for provider in storybook semaphore; do
  : > "$LOG"
  if [[ "$provider" == storybook ]]; then checks=storybook; else checks=code_analysis; fi
  if NODE_TEST_VERSION=26.13.1 bash "$runner" "$provider" "$sha" "$checks"; then exit 1; fi
  expect 'node --version'
  expect 'curl '
  absent 'run build:storybook'
  absent 'run check:duplicates'
done
if bash "$runner" semaphore "$sha" e2e; then exit 1; fi
echo "External check selection passed"


