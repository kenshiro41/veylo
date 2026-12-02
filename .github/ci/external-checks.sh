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
  *) exit 1 ;;
esac
[[ -n "$checks" && "$checks" != ,* && "$checks" != *, && "$checks" != *,,* ]]
IFS=, read -ra requested <<< "$checks"
for key in "${requested[@]}"; do
  [[ " $allowed " == *" $key "* && -n "$key" ]]
done

selected() {
  [[ ",$checks," == *",$1,"* ]]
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

case "$provider" in
  circleci) circle_checks ;;
  storybook)
    install_browser
    bun run build:storybook
    bun run test:storybook
    ;;
esac
