#!/usr/bin/env bash
set -euo pipefail

provider=$1
expected=$2
checks=$3
base=${4:-}
head=${5:-}
[[ "$expected" =~ ^[0-9a-f]{40}$ && "$(git rev-parse HEAD)" == "$expected" ]]
if [[ -n "$base" || -n "$head" ]]; then
  [[ "$base" =~ ^[0-9a-f]{40}$ && "$head" =~ ^[0-9a-f]{40}$ ]]
  [[ "$(git rev-parse HEAD^1)" == "$base" && "$(git rev-parse HEAD^2)" == "$head" ]]
fi

case "$provider" in
  circleci) allowed="e2e a11y visual pwa preview" ;;
  storybook) allowed="storybook" ;;
  semaphore) allowed="coverage mutation perf code_analysis" ;;
  *) exit 1 ;;
esac
[[ -n "$checks" && "$checks" != ,* && "$checks" != *, && "$checks" != *,,* ]]
IFS=, read -ra requested <<< "$checks"
for key in "${requested[@]}"; do
  [[ " $allowed " == *" $key "* && -n "$key" ]]
done

start_seconds=$SECONDS
node_dir=
# Publish only numeric timing/coverage and fixed check identifiers, not test
# logs, screenshots, storage state or recovery data.
record_summary() {
  local result=$?
  trap - EXIT
  if [[ -n "$node_dir" ]]; then rm -rf -- "$node_dir"; fi
  rm -rf -- .external-ci-artifacts
  mkdir -p .external-ci-artifacts
  printf '{"sha":"%s","provider":"%s","checks":"%s","elapsed_seconds":%s,"exit_code":%s}\n' \
    "$expected" "$provider" "$checks" "$((SECONDS - start_seconds))" "$result" > .external-ci-artifacts/summary.json
  if [[ "$provider" == semaphore ]] && selected coverage && [[ -f coverage/coverage-summary.json ]]; then
    jq -e '.total | {lines,statements,functions,branches} | map_values({total,covered,skipped,pct})' \
      coverage/coverage-summary.json > .external-ci-artifacts/coverage-totals.json || rm -f .external-ci-artifacts/coverage-totals.json
  fi
  exit "$result"
}
trap record_summary EXIT

selected() {
  [[ ",$checks," == *",$1,"* ]]
}

# Storybook and the jscpd npm launcher use real Node.js. Reuse the image's
# runtime only if it matches the repository pin; otherwise download the
# official Linux distribution for this architecture for this job only.
prepare_node() {
  local version arch archive url actual
  version=$(cat .node-version)
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
  if actual=$(node --version 2>/dev/null) && [[ "$actual" == "v$version" ]]; then
    return
  fi
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64) arch=arm64 ;;
    *) echo "Unsupported Node.js architecture" >&2; return 1 ;;
  esac
  node_dir=$(mktemp -d)
  archive="node-v$version-linux-$arch.tar.xz"
  url="https://nodejs.org/dist/v$version"
  curl --fail --silent --show-error --location --retry 3 "$url/SHASUMS256.txt" -o "$node_dir/SHASUMS256.txt"
  curl --fail --silent --show-error --location --retry 3 "$url/$archive" -o "$node_dir/$archive"
  (
    cd "$node_dir"
    awk -v archive="$archive" '$2 == archive {print; found++} END {if (found != 1) exit 1}' SHASUMS256.txt |
      sha256sum --check --strict
    tar -xJf "$archive"
    rm -- "$archive" SHASUMS256.txt
  )
  export PATH="$node_dir/node-v$version-linux-$arch/bin:$PATH"
  actual=$(node --version)
  [[ "$actual" == "v$version" ]]
}

install_browser() {
  bun --bun node_modules/@playwright/test/cli.js install --with-deps chromium
}

# Select projects instead of individual files. Share one server per mode.
circle_checks() {
  install_browser
  if selected visual; then
    sudo apt-get update
    sudo apt-get install -y fontconfig fonts-noto-cjk fonts-noto-color-emoji fonts-liberation fonts-dejavu-core
  fi
  projects=()
  if selected e2e; then projects+=(--project=e2e); fi
  if selected a11y; then projects+=(--project=accessibility); fi
  if (( ${#projects[@]} )); then
    bun run --bun playwright test "${projects[@]}"
  fi
  if selected visual || selected pwa || selected preview; then
    bun run build
    projects=()
    if selected pwa; then projects+=(--project=pwa); fi
    if selected visual; then projects+=(--project=visual); fi
    if selected preview; then projects+=(--project=production); fi
    bun run test:preview "${projects[@]}" --update-snapshots=none
    if selected preview; then
      bun run cf deploy --dry-run
    fi
  fi
}

semaphore_checks() {
  if selected coverage || selected mutation || selected perf; then
    install_browser
  fi
  if selected coverage; then
    bun run test:coverage
  fi
  if selected mutation; then
    bun run test:mutation:targets
  fi
  if selected perf; then
    bun run perf
  fi
  if selected code_analysis; then
    prepare_node
    bun run check:unused
    bun run check:duplicates
    bun run check:duplicates:tests
  fi
}

case "$provider" in
  circleci) circle_checks ;;
  semaphore) semaphore_checks ;;
  storybook)
    prepare_node
    install_browser
    bun run build:storybook
    bun run test:storybook
    ;;
esac
