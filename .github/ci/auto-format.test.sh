#!/usr/bin/env bash
set -euo pipefail
ci_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
formatter="$ci_dir/auto-format.sh"
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT

git init -q --bare "$root/remote.git"
git init -q "$root/work"
cd "$root/work"
git config user.name CI
git config user.email ci@example.invalid
git config commit.gpgsign false
echo original > code.ts
echo lock > bun.lock
git add .
git commit -qm initial
ancestor=$(git rev-parse HEAD)
echo head > code.ts
git commit -qam head
head=$(git rev-parse HEAD)
git remote add origin "$root/remote.git"
git push -q origin "$head:refs/heads/pr"
remote_head() {
  git --git-dir="$root/remote.git" rev-parse refs/heads/pr
}

# Substitute only the external formatter commands. All Git operations are real.
mkdir "$root/bin"
cat > "$root/bin/bun" <<'BUN'
#!/usr/bin/env bash
set -euo pipefail
echo "$2" >> "$CALLS"
case "$2:${SCENARIO:-clean}" in
  lint:fix:lint-failure) exit 1 ;;
  format:fix) echo fixed > code.ts ;;
  format:lock) echo changed > bun.lock ;;
  format:format-failure|format:check:check-failure) exit 1 ;;
  format:check-failure) echo fixed > code.ts ;;
esac
BUN
chmod +x "$root/bin/bun"
export PATH="$root/bin:$PATH"
export CALLS="$root/calls"
export GITHUB_OUTPUT="$root/output"

expect_failure() {
  if "$@"; then
    echo "Unexpected success: $*" >&2
    exit 1
  fi
}

reset_case() {
  git checkout -q --detach "$head"
  git reset -q --hard "$head"
  : > "$CALLS"
  : > "$GITHUB_OUTPUT"
}

reset_case
SCENARIO=clean bash "$formatter" prepare "$head" true
grep -Fxq lint=success "$GITHUB_OUTPUT"
grep -Fxq changed=false "$GITHUB_OUTPUT"
[[ "$(cat "$CALLS")" == $'lint:fix\nformat' ]]
[[ "$(git rev-parse HEAD)" == "$head" ]]
bash "$formatter" require-current success false

reset_case
SCENARIO=clean bash "$formatter" prepare "$head" false
grep -Fxq lint=skipped "$GITHUB_OUTPUT"
grep -Fxq changed=false "$GITHUB_OUTPUT"
[[ "$(cat "$CALLS")" == format ]]
bash "$formatter" require-current skipped ""
expect_failure bash "$formatter" require-current success true
expect_failure bash "$formatter" require-current failure false
expect_failure bash "$formatter" require-current success ""
expect_failure bash "$formatter" require-current cancelled ""

reset_case
SCENARIO=lint-failure bash "$formatter" prepare "$head" true
grep -Fxq lint=failure "$GITHUB_OUTPUT"
grep -Fxq changed=false "$GITHUB_OUTPUT"
[[ "$(git rev-parse HEAD)" == "$head" ]]

for scenario in lock format-failure check-failure; do
  reset_case
  export SCENARIO="$scenario"
  expect_failure bash "$formatter" prepare "$head" true
  [[ "$(git rev-parse HEAD)" == "$head" ]]
  [[ "$(remote_head)" == "$head" ]]
  expect_failure grep -q '^changed=true$' "$GITHUB_OUTPUT"
done
unset SCENARIO

reset_case
SCENARIO=fix bash "$formatter" prepare "$head" true
grep -Fxq changed=true "$GITHUB_OUTPUT"
[[ "$(cat "$CALLS")" == $'lint:fix\nformat\nformat:check' ]]
fixed=$(git rev-parse HEAD)
[[ "$(git rev-parse HEAD^)" == "$head" ]]
[[ "$(git show HEAD:code.ts)" == fixed ]]
git diff --binary "$head" HEAD > "$root/format.patch"
for scenario in lock added deleted type; do
  git reset -q --hard "$head"
  case "$scenario" in
    lock) echo changed > bun.lock ;;
    added) echo added > added.ts ;;
    deleted) rm code.ts ;;
    type) rm code.ts; ln -s bun.lock code.ts ;;
  esac
  git add -A
  git diff --cached --binary > "$root/$scenario.patch"
done

# The writer receives only a patch and starts from a separate checkout.
git clone -q --no-checkout "$root/remote.git" "$root/writer"
cd "$root/writer"
git checkout -q --detach "$head"
for scenario in lock added deleted type; do
  expect_failure bash "$formatter" apply-patch "$head" "$root/$scenario.patch"
  [[ "$(git rev-parse HEAD)" == "$head" ]]
  [[ "$(remote_head)" == "$head" ]]
  git reset -q --hard "$head"
  git clean -qfd
done
expect_failure bash "$formatter" apply-patch "$ancestor" "$root/format.patch"
echo dirty > code.ts
expect_failure bash "$formatter" apply-patch "$head" "$root/format.patch"
git reset -q --hard "$head"
bash "$formatter" apply-patch "$head" "$root/format.patch"
fixed=$(git rev-parse HEAD)
[[ "$(git rev-parse HEAD^)" == "$head" ]]
[[ "$(git show HEAD:code.ts)" == fixed ]]
bash "$formatter" push "$head" pr
[[ "$(remote_head)" == "$fixed" ]]
git config user.name CI
git config user.email ci@example.invalid
git config commit.gpgsign false

# Rollback, deletion and competing updates must never be overwritten.
git --git-dir="$root/remote.git" update-ref refs/heads/pr "$ancestor"
expect_failure bash "$formatter" push "$head" pr
[[ "$(remote_head)" == "$ancestor" ]]
git --git-dir="$root/remote.git" update-ref -d refs/heads/pr
expect_failure bash "$formatter" push "$head" pr
expect_failure git --git-dir="$root/remote.git" show-ref --verify --quiet refs/heads/pr

git checkout -q --detach "$head"
echo concurrent > code.ts
git commit -qam concurrent
concurrent=$(git rev-parse HEAD)
git push -q origin "$concurrent:refs/heads/pr"
git checkout -q --detach "$fixed"
expect_failure bash "$formatter" push "$head" pr
[[ "$(remote_head)" == "$concurrent" ]]

# A lease cannot authorize an arbitrary commit, even when the remote matches.
expect_failure bash "$formatter" push "$concurrent" pr
[[ "$(remote_head)" == "$concurrent" ]]
# Existing PRs may lack the current control scripts or retain an obsolete version.
check_old_head() (
  local version=$1
  local fixture="$root/$version"
  mkdir -p "$fixture/work" "$fixture/runner"
  git init -q --bare "$fixture/remote.git"
  git init -q "$fixture/work"
  cd "$fixture/work"
  git config user.name CI
  git config user.email ci@example.invalid
  git config commit.gpgsign false
  mkdir -p docs .github/ci
  echo original > code.ts
  echo lock > bun.lock
  if [[ "$version" == obsolete ]]; then
    printf '#!/usr/bin/env bash\nexit 99\n' > .github/ci/auto-format.sh
    cp .github/ci/auto-format.sh .github/ci/check-paths.sh
  fi
  git add .
  git commit -qm initial
  local initial
  initial=$(git rev-parse HEAD)
  echo docs > docs/guide.md
  git add docs
  git commit -qm docs
  local old_head
  old_head=$(git rev-parse HEAD)
  git remote add origin "$fixture/remote.git"
  git push -q origin "$old_head:refs/heads/pr"

  git checkout -q --detach "$initial"
  mkdir -p .github/ci
  cp "$ci_dir/auto-format.sh" "$ci_dir/check-paths.sh" "$ci_dir/selection-flags.json" .github/ci/
  git add .github/ci
  git commit -qm 'new CI controls'
  local base workflow_sha
  base=$(git rev-parse HEAD)
  git merge -q --no-ff --no-edit "$old_head"
  workflow_sha=$(git rev-parse HEAD)

  : > "$GITHUB_OUTPUT"
  expect_failure env RUNNER_TEMP="$fixture/runner" bash .github/ci/auto-format.sh checkout-head "$base" "$old_head"
  [[ "$(git rev-parse HEAD)" == "$workflow_sha" ]]
  RUNNER_TEMP="$fixture/runner" bash .github/ci/auto-format.sh checkout-head "$workflow_sha" "$old_head"
  local directory
  directory=$(sed -n 's/^directory=//p' "$GITHUB_OUTPUT")
  [[ "$directory" == "$fixture/runner/"* ]]
  [[ "$(git rev-parse HEAD)" == "$old_head" ]]
  [[ -z "$(git status --porcelain)" ]]

  local changes
  changes=$(GITHUB_RUN_ATTEMPT=1 bash "$directory/check-paths.sh" "$base" "$old_head" head)
  grep -Fxq static=false <<< "$changes"
  : > "$GITHUB_OUTPUT"
  : > "$CALLS"
  SCENARIO=fix bash "$directory/auto-format.sh" prepare "$old_head" false
  grep -Fxq lint=skipped "$GITHUB_OUTPUT"
  grep -Fxq changed=true "$GITHUB_OUTPUT"
  [[ "$(cat "$CALLS")" == $'format\nformat:check' ]]
  [[ "$(git diff --name-only "$old_head" HEAD)" == code.ts ]]
  [[ "$(git show HEAD:code.ts)" == fixed ]]
  git diff --binary "$old_head" HEAD > "$fixture/format.patch"
  git clone -q --no-checkout "$fixture/remote.git" "$fixture/writer"
  cd "$fixture/writer"
  git checkout -q --detach "$old_head"
  bash "$directory/auto-format.sh" apply-patch "$old_head" "$fixture/format.patch"
  bash "$directory/auto-format.sh" push "$old_head" pr
  [[ "$(git --git-dir="$fixture/remote.git" rev-parse refs/heads/pr)" == "$(git rev-parse HEAD)" ]]
)

check_old_head missing
check_old_head obsolete
echo "Automatic formatting boundaries passed"
