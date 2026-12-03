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
if [[ -n "${EXPECTED_NODE_VERSION:-}" ]]; then
  actual=$(node --version) || exit 1
  [[ "$actual" == "$EXPECTED_NODE_VERSION" ]] || exit 1
fi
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
[[ -n "${NODE_FIXTURE_DIR:-}" ]] || exit 1
while (( $# )); do
  case "$1" in
    --fail|--silent|--show-error|--location) shift ;;
    --retry) shift 2 ;;
    -o) destination=$2; shift 2 ;;
    https://nodejs.org/dist/v26.14.0/*) file=${1##*/}; shift ;;
    *) exit 1 ;;
  esac
done
cp -- "$NODE_FIXTURE_DIR/$file" "$destination"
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
# Use the real archive/checksum tools with local fixtures, never the network.
case "$(uname -m)" in
  x86_64) node_arch=x64 ;;
  aarch64) node_arch=arm64 ;;
  *) echo "Unsupported fixture architecture" >&2; exit 1 ;;
esac
node_distribution="node-v26.14.0-linux-$node_arch"
node_archive="$node_distribution.tar.xz"

make_node_fixture() {
  local directory=$1 version=$2 status=$3
  mkdir -p "$directory/$node_distribution/bin"
  cat > "$directory/$node_distribution/bin/node" <<STUB
#!/usr/bin/env bash
printf 'fixture node %s\\n' "\$*" >> "\$LOG"
printf 'v%s\\n' '$version'
exit $status
STUB
  chmod +x "$directory/$node_distribution/bin/node"
  tar -cJf "$directory/$node_archive" -C "$directory" "$node_distribution"
  (cd "$directory"; sha256sum "$node_archive" > SHASUMS256.txt)
  rm -rf "$directory/$node_distribution"
}
make_node_fixture "$tmp/node-valid" 26.14.0 0
make_node_fixture "$tmp/node-corrupt" 26.14.0 0
# Keep the altered archive valid so only the checksum can reject it.
tar -xJf "$tmp/node-corrupt/$node_archive" -C "$tmp/node-corrupt"
printf 'tampered' > "$tmp/node-corrupt/$node_distribution/tampered"
tar -cJf "$tmp/node-corrupt/$node_archive" -C "$tmp/node-corrupt" "$node_distribution"
rm -rf "$tmp/node-corrupt/$node_distribution"
make_node_fixture "$tmp/node-wrong-version" 26.13.1 0
make_node_fixture "$tmp/node-failed-version" 26.14.0 1

expect_summary() {
  local outcome=$1
  jq -e --arg sha "$sha" --arg provider "$provider" --arg checks "$checks" --arg outcome "$outcome" '
    .sha == $sha and .provider == $provider and .checks == $checks and
    (if $outcome == "success" then .exit_code == 0 else .exit_code != 0 end)
  ' .external-ci-artifacts/summary.json >/dev/null
}

# A mismatched runtime must use the verified distribution or fail closed.
for provider in storybook semaphore; do
  : > "$LOG"
  if [[ "$provider" == storybook ]]; then checks=storybook; else checks=code_analysis; fi
  NODE_TEST_VERSION=26.13.1 NODE_FIXTURE_DIR="$tmp/node-valid" EXPECTED_NODE_VERSION=v26.14.0 \
    bash "$runner" "$provider" "$sha" "$checks"
  expect 'node --version'
  expect "https://nodejs.org/dist/v26.14.0/$node_archive"
  expect 'fixture node --version'
  if [[ "$provider" == storybook ]]; then
    expect 'run build:storybook'
    expect 'run test:storybook'
  else
    expect 'run check:unused'
    expect 'run check:duplicates'
    expect 'run check:duplicates:tests'
  fi
  expect_summary success

  for fixture in missing corrupt wrong-version failed-version; do
    : > "$LOG"
    if NODE_TEST_VERSION=26.13.1 NODE_FIXTURE_DIR="$tmp/node-$fixture" EXPECTED_NODE_VERSION=v26.14.0 \
      bash "$runner" "$provider" "$sha" "$checks"; then exit 1; fi
    expect 'node --version'
    expect 'curl '
    if [[ "$fixture" == missing || "$fixture" == corrupt ]]; then
      absent 'fixture node --version'
    else
      expect 'fixture node --version'
    fi
    if [[ "$fixture" != missing ]]; then
      expect "https://nodejs.org/dist/v26.14.0/$node_archive"
    fi
    absent '|'
    expect_summary failure
  done
done
if bash "$runner" semaphore "$sha" e2e; then exit 1; fi
echo "External check selection passed"


