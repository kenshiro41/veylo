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
printf '26.14.0\n' > .node-version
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
  head_output=$(GITHUB_RUN_ATTEMPT=1 bash "$detector" "$base" "$head" head)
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
  expect "$head_output" static "$expected_static"
  expect "$head_output" runtime "$expected_runtime"
  expect "$head_output" deploy "$expected_deploy"
  expect "$output" static "$expected_static"
  expect "$output" runtime "$expected_runtime"
  expect "$output" deploy "$expected_deploy"
}

for path in docs/guide.md README.md AGENTS.md .agents/skills/example/SKILL.md \
  .serena/project.yml .vscode/settings.json .env.example .ignore knip.json \
  .jscpd.json .jscpd-tests.json .github/cloudflare-build-watch.json; do
  check_path "$path" false false false
  expect "$output" dependencies false
  expect "$output" workflows false
  expect "$output" performance false
done
for path in tests/e2e/editor.spec.ts tests/e2e/editor.fixture.ts \
  tests/visual/ui-visual.spec.ts-snapshots/editor.png apps/web/storybook/button.stories.tsx \
  apps/web/storybook/main.ts playwright.config.ts playwright.preview.config.ts scripts/visual-rebaseline.ts \
  scripts/measure-web-assets.ts packages/db/migrations/meta/_journal.json; do
  check_path "$path" true false false
  expect "$output" dependencies false
  expect "$output" workflows false
  expect "$output" performance false
done
check_path .github/workflows/dependency-audit.yml false false false
expect "$output" dependencies true
expect "$output" workflows true
expect "$output" performance false
check_path .github/actionlint.yaml false false false
expect "$output" dependencies false
expect "$output" workflows true
expect "$output" performance false
for path in apps/api/src/index.ts apps/web/src/example.test.ts \
  packages/db/migrations/001.sql apps/web/wrangler.prod.jsonc \
  scripts/deploy-config.ts .oxlintrc.json tests/fixtures/example.ts \
  scripts/security-audit.test.ts scripts/worker-runtime.test.ts tests/e2e/example.test.ts \
  apps/web/src/application/account/passkey-mock.ts packages/crypto/src/crypto.fixture.ts \
  apps/web/public/icon.svg scripts/bun-compat.ts unknown.config; do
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
mkdir -p apps/web/storybook
printf 'story\n' > apps/web/storybook/example.stories.tsx
printf 'changed\n' > apps/api/src/index.ts
compare
expect "$output" runtime true
expect "$output" deploy true

reset_case
git mv apps/api/src/index.ts docs/moved.md
compare
expect "$output" runtime true
reset_case
git rm -q apps/api/src/index.ts
compare
expect "$output" runtime true

# The head detector uses the common ancestor, even if main advanced.
reset_case
echo main > apps/api/src/index.ts
git commit -qam main
advanced_base=$(git rev-parse HEAD)
reset_case
echo docs > docs/guide.md
git commit -qam docs
head=$(git rev-parse HEAD)
expect "$(GITHUB_RUN_ATTEMPT=1 bash "$detector" "$advanced_base" "$head" head)" static false
expect "$(GITHUB_RUN_ATTEMPT=1 bash "$detector" invalid "$head" head)" static true
expect "$(GITHUB_RUN_ATTEMPT=2 bash "$detector" "$base" "$head" head)" static true
expect "$(GITHUB_RUN_ATTEMPT=1 bash "$detector" "$base" "$advanced_base" head)" static true

# Comparison failure and explicit reruns must enable every check.
for output in "$(GITHUB_RUN_ATTEMPT=1 bash "$detector" invalid "$head")" \
  "$(GITHUB_RUN_ATTEMPT=2 bash "$detector" "$base" "$head")"; do
  for key in static runtime deploy performance dependencies workflows browser e2e a11y visual storybook pwa preview coverage mutation perf code_analysis; do
    expect "$output" "$key" true
  done
done
for path in tests/accessibility/ui-accessibility.spec.ts tests/visual/ui-visual.spec.ts \
  tests/pwa/pwa.spec.ts tests/production/design-baseline.spec.ts \
  tests/fixtures/browser/veylo.fixture.ts playwright.config.ts playwright.preview.config.ts; do
  check_path "$path" true false false
  expect "$output" browser true
  expect "$head_output" browser true
done
check_path tests/fixtures/example.ts true true true
expect "$output" browser false
check_path tests/visual/example.test.ts true true true
expect "$output" browser true
check_path docs/guide.md false false false
expect "$output" browser false
# Verify all external flags, in both merge and head modes.
expect_external() {
  local key
  for key in e2e a11y visual storybook pwa preview coverage mutation perf code_analysis; do
    case " $* " in
      *" $key "*) expect "$output" "$key" true; expect "$head_output" "$key" true ;;
      *) expect "$output" "$key" false; expect "$head_output" "$key" false ;;
    esac
  done
}
check_path docs/guide.md false false false
expect_external

# Node is used only by the Cloudflare build-watch workflow, not by the
# Bun-based application or external suites. Keep fallbacks conservative.
reset_case
printf '26.14.1\n' > .node-version
compare
for key in static runtime deploy performance dependencies workflows browser e2e a11y visual storybook pwa preview coverage mutation perf code_analysis; do
  expect "$head_output" "$key" false
  expect "$output" "$key" false
done
merge_failure=$(GITHUB_RUN_ATTEMPT=1 bash "$detector" invalid "$head")
merge_rerun=$(GITHUB_RUN_ATTEMPT=2 bash "$detector" "$base" "$head")
git checkout -q --detach "$head"
head_failure=$(GITHUB_RUN_ATTEMPT=1 bash "$detector" invalid "$head" head)
head_rerun=$(GITHUB_RUN_ATTEMPT=2 bash "$detector" "$base" "$head" head)
for fallback in "$merge_failure" "$merge_rerun" "$head_failure" "$head_rerun"; do
  for key in static runtime deploy performance dependencies workflows browser e2e a11y visual storybook pwa preview coverage mutation perf code_analysis; do
    expect "$fallback" "$key" true
  done
done

for path in apps/api/src/index.ts unknown.config; do
  reset_case
  printf '26.14.1\n' > .node-version
  printf 'changed\n' > "$path"
  compare
  for key in static runtime deploy; do
    expect "$head_output" "$key" true
    expect "$output" "$key" true
  done
  expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis
done

reset_case
git rm -q .node-version
compare
expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis

check_path apps/api/src/index.ts true true true
expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis
check_path packages/db/migrations/001.sql true true true
expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis
check_path apps/api/src/observability/log-failure.ts true true true
expect_external coverage mutation
check_path apps/web/src/example.test.ts true true true
expect_external coverage mutation
check_path tests/e2e/example.test.ts true true true
expect_external coverage mutation
check_path apps/web/src/ui/example.module.css true true true
expect_external e2e a11y visual storybook pwa preview perf
check_path tests/visual/ui-visual.spec.ts true false false
expect_external visual
check_path tests/e2e/editor.fixture.ts true false false
expect_external e2e
check_path tests/fixtures/browser/veylo.fixture.ts true false false
expect_external e2e a11y visual pwa preview
check_path tests/accessibility/ui-accessibility.spec.ts true false false
expect_external a11y
check_path tests/pwa/approval-link.spec.ts true false false
expect_external pwa
check_path tests/production/design-baseline.spec.ts true false false
expect_external preview
check_path tests/visual/ui-visual.spec.ts-snapshots/editor.png true false false
expect_external visual
check_path playwright.preview.config.ts true false false
expect_external visual pwa preview
check_path playwright.config.ts true false false
expect_external e2e a11y visual pwa preview
check_path knip.json false false false
expect_external code_analysis
check_path scripts/performance/report.test.ts true false false
expect_external perf
check_path mutator.config.ts true true true
expect_external mutation
reset_case
git rm -q docs/guide.md
compare
expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis
for path in .circleci/config.yml .semaphore/external-pr.yml .semaphore/external-release.yml; do
  check_path "$path" true true true
  expect "$head_output" workflows true
  expect "$output" workflows true
  expect_external e2e a11y visual storybook pwa preview coverage mutation perf code_analysis
done
echo "CI path selection passed"
