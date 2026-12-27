#!/usr/bin/env bash
set -euo pipefail

base=$1
head=$2
flags_file="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/selection-flags.json"

emit_selected() {
  node --input-type=commonjs -e 'const flags = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); const keys = process.argv[2] === "all" ? [...flags.base, ...flags.suites] : flags.suites; for (const key of keys) console.log(key + "=true")' "$flags_file" "$1"
}

# Refuse to narrow checks when the event or comparison cannot be verified.
all_checks() {
  emit_selected all
  exit 0
}

[[ "${GITHUB_RUN_ATTEMPT:-1}" == 1 ]] || all_checks
case "${3:-merge}" in
  all) all_checks ;;
  head)
    # The formatter edits the actual head, not the synthetic merge commit.
    [[ "$(git rev-parse HEAD)" == "$head" ]] || all_checks
    base=$(git merge-base --all "$base" "$head") || all_checks
    [[ "$base" =~ ^[0-9a-f]{40}$ ]] || all_checks
    ;;
  merge)
    [[ "$(git rev-parse HEAD^1 2>/dev/null)" == "$base" &&
       "$(git rev-parse HEAD^2 2>/dev/null)" == "$head" ]] || all_checks
    ;;
  *)
    exit 1
    ;;
esac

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
  ':(exclude).env.example'
  ':(exclude).ignore'
  ':(exclude)knip.json'
  ':(exclude).jscpd.json'
  ':(exclude).jscpd-tests.json'
  ':(exclude).github/workflows/dependency-audit.yml'
  ':(exclude).github/cloudflare-build-watch.json'
  ':(exclude).github/actionlint.yaml'
)
# E2E and Storybook are separate runners. Keep unknown test paths and shared
# fixtures in the default runtime group; Vitest also discovers tests/**/*.test.ts.
independent_tools=(
  ':(exclude,glob)tests/e2e/**/*.spec.ts'
  ':(exclude,glob)tests/e2e/**/*.fixture.ts'
  ':(exclude,glob)tests/accessibility/**/*.spec.ts'
  ':(exclude,glob)tests/accessibility/**/*.fixture.ts'
  ':(exclude,glob)tests/visual/**/*.spec.ts'
  ':(exclude,glob)tests/visual/**/*.fixture.ts'
  ':(exclude,glob)tests/pwa/**/*.spec.ts'
  ':(exclude,glob)tests/pwa/**/*.fixture.ts'
  ':(exclude,glob)tests/production/**/*.spec.ts'
  ':(exclude,glob)tests/production/**/*.fixture.ts'
  ':(exclude,glob)tests/fixtures/browser/**/*.fixture.ts'
  ':(exclude,glob)tests/visual/**/*.spec.ts-snapshots/**'
  ':(exclude,glob)apps/web/storybook/**'
  ':(exclude)playwright.config.ts'
  ':(exclude)playwright.preview.config.ts'
  ':(exclude)playwright.functional-preview.config.ts'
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

browser=$(changed tests/e2e tests/accessibility tests/visual tests/pwa tests/production \
  tests/fixtures/browser playwright.config.ts playwright.preview.config.ts playwright.functional-preview.config.ts package.json bun.lock bunfig.toml \
  .github/workflows/pr-tests.yml .github/ci)
printf '%s\n' "browser=$browser"

printf '%s\n' "static=$static" "runtime=$runtime" "deploy=$deploy" \
  "performance=$performance" "dependencies=$dependencies" "workflows=$workflows"

# A narrow classification is allowed only for paths with an established
# independent contract. Shared API/DB/crypto/UI code and unknown paths can
# affect displayed data, errors or interaction and therefore enable all.
suite_scoped=(
  ":(exclude,glob)tests/**/*.test.ts"
  ":(exclude,glob)apps/**/src/**/*.test.ts"
  ":(exclude,glob)apps/web/src/**/*.test.tsx"
  ":(exclude,glob)packages/**/src/**/*.test.ts"
  ":(exclude,glob)apps/web/src/**/*.css"
  ":(exclude)apps/api/src/observability/log-failure.ts"
  ":(exclude,glob)scripts/mutator/**"
  ":(exclude)mutator.config.ts"
  ":(exclude)mutator.accepted.json"
  ":(exclude,glob)scripts/performance/**"
  ":(exclude)scripts/deploy.ts"
  ":(exclude)scripts/deploy.test.ts"
  ":(exclude)scripts/deploy-config.ts"
  ":(exclude)playwright.config.ts"
)
if [[ "$(changed . "${non_code[@]}" "${independent_tools[@]}" "${suite_scoped[@]}")" == true ]] ||
   ! git diff --quiet --no-renames --diff-filter=D "$base" HEAD --; then
  emit_selected suites
  exit 0
fi

# Suite-specific paths select only that suite; shared Playwright fixtures
# and base configuration select all five Playwright projects.
browser_common=(playwright.config.ts tests/fixtures/browser ':(glob)apps/web/src/**/*.css')
preview_common=("${browser_common[@]}" playwright.preview.config.ts)
e2e=$(changed tests/e2e playwright.functional-preview.config.ts "${browser_common[@]}" ':(exclude,glob)**/*.test.ts')
a11y=$(changed tests/accessibility playwright.functional-preview.config.ts "${browser_common[@]}" ':(exclude,glob)**/*.test.ts')
visual=$(changed tests/visual "${preview_common[@]}" scripts/visual-rebaseline.ts ':(exclude,glob)**/*.test.ts')
storybook=$(changed apps/web/storybook ':(glob)apps/web/src/**/*.css')
pwa=$(changed tests/pwa "${preview_common[@]}" ':(exclude,glob)**/*.test.ts')
preview=$(changed tests/production "${preview_common[@]}" scripts/measure-web-assets.ts \
  scripts/deploy.ts scripts/deploy.test.ts scripts/deploy-config.ts ':(glob)packages/db/migrations/meta/**' \
  ':(exclude,glob)tests/production/**/*.test.ts')
coverage=$(changed ':(glob)apps/**/src/**/*.test.ts' ':(glob)apps/web/src/**/*.test.tsx' ':(glob)packages/**/src/**/*.test.ts' \
  ':(glob)tests/**/*.test.ts' apps/api/src/observability/log-failure.ts)
mutation=$(changed ':(glob)apps/**/src/**/*.test.ts' ':(glob)apps/web/src/**/*.test.tsx' ':(glob)packages/**/src/**/*.test.ts' \
  ':(glob)tests/**/*.test.ts' apps/api/src/observability/log-failure.ts \
  scripts/mutator mutator.config.ts mutator.accepted.json)
perf=$(changed scripts/performance ':(glob)apps/web/src/**/*.css')
code_analysis=$(changed knip.json .jscpd.json .jscpd-tests.json)
printf '%s\n' "e2e=$e2e" "a11y=$a11y" "visual=$visual" "storybook=$storybook" \
  "pwa=$pwa" "preview=$preview" "coverage=$coverage" "mutation=$mutation" \
  "perf=$perf" "code_analysis=$code_analysis"
