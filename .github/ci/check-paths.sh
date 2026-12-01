#!/usr/bin/env bash
set -euo pipefail

base=$1
head=$2
# GitHub checks out the synthetic merge commit. Refuse to narrow checks
# unless both parents match the event and this is the initial attempt.
if [[ "$(git rev-parse HEAD^1 2>/dev/null)" != "$base" ||
      "$(git rev-parse HEAD^2 2>/dev/null)" != "$head" ||
      "${GITHUB_RUN_ATTEMPT:-1}" != 1 ]]; then
  for check in static runtime deploy performance dependencies workflows; do
    echo "$check=true"
  done
  exit 0
fi

changed() {
  local result=0
  git diff --quiet --no-renames "$base" HEAD -- "$@" || result=$?
  # Both a difference and an unsuccessful comparison require checks.
  if [[ "$result" == 0 ]]; then
    echo false
  else
    echo true
  fi
}

non_code=(
  ':(exclude,glob)docs/**'
  ':(exclude)README.md'
  ':(exclude)AGENTS.md'
  ':(exclude,glob).agents/**/*.md'
  ':(exclude,glob).serena/**'
  ':(exclude,glob).vscode/**'
  ':(exclude).github/cloudflare-build-watch.json'
  ':(exclude).env.example'
  ':(exclude).ignore'
  ':(exclude)knip.json'
  ':(exclude).jscpd.json'
  ':(exclude).jscpd-tests.json'
  ':(exclude).github/workflows/dependency-audit.yml'
  ':(exclude).github/actionlint.yaml'
)
# E2E and Storybook are separate runners. Keep unknown test paths and shared
# fixtures in the default runtime group; Vitest also discovers tests/**/*.test.ts.
independent_tools=(
  ':(exclude,glob)tests/e2e/**/*.spec.ts'
  ':(exclude,glob)tests/e2e/**/*.fixture.ts'
  ':(exclude,glob)tests/e2e/**/*.spec.ts-snapshots/**'
  ':(exclude,glob)apps/web/storybook/**'
  ':(exclude)playwright.config.ts'
  ':(exclude)scripts/visual-rebaseline.ts'
  ':(exclude)scripts/measure-web-assets.ts'
  ':(exclude,glob)packages/db/migrations/meta/**'
)

# Keep shared implementation, fixtures, SQL, configuration and unknown
# paths together. Only independently scoped tooling may skip runtime suites.
static=$(changed . "${non_code[@]}")
runtime=$(changed . "${non_code[@]}" "${independent_tools[@]}" \
  ':(exclude,glob)scripts/performance/**' \
  ':(exclude)scripts/deploy.ts' \
  ':(exclude)scripts/deploy.test.ts')
deploy=$(changed . "${non_code[@]}" "${independent_tools[@]}" ':(exclude,glob)scripts/performance/**')
performance=$(changed scripts/performance package.json bun.lock bunfig.toml \
  ':(glob)**/package.json' tsconfig.json .oxlintrc.json .github/workflows/pr-tests.yml .github/actions .github/ci)
dependencies=$(changed bun.lock bunfig.toml ':(glob)**/package.json' \
  .github/workflows/pr-tests.yml .github/workflows/dependency-audit.yml .github/actions .github/ci)
workflows=$(changed .github/workflows .github/actions .github/actionlint.yaml .github/ci)

printf '%s\n' "static=$static" "runtime=$runtime" "deploy=$deploy" \
  "performance=$performance" "dependencies=$dependencies" "workflows=$workflows"
