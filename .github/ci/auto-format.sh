#!/usr/bin/env bash
set -euo pipefail

case "$1" in
  checkout-head)
    workflow_sha=$2
    head_sha=$3
    [[ "$(git rev-parse HEAD)" == "$workflow_sha" ]]
    # Keep the workflow's control scripts outside the head being formatted.
    directory=$(mktemp -d "$RUNNER_TEMP/veylo-ci.XXXXXX")
    for script in auto-format.sh check-paths.sh selection-flags.json; do
      git show "$workflow_sha:.github/ci/$script" > "$directory/$script"
    done
    git checkout --detach "$head_sha"
    [[ "$(git rev-parse HEAD)" == "$head_sha" ]]
    echo "directory=$directory" >> "$GITHUB_OUTPUT"
    ;;
  prepare)
    expected_sha=$2
    static_changed=$3
    [[ "$(git rev-parse HEAD)" == "$expected_sha" ]]
    [[ -z "$(git status --porcelain)" ]]

    # Non-fixable lint errors still require read-only lint on the final revision.
    lint=skipped
    if [[ "$static_changed" != false ]]; then
      lint=success
      bun run lint:fix || lint=failure
    fi
    echo "lint=$lint" >> "$GITHUB_OUTPUT"
    bun run format
    git add -u
    git diff --cached --quiet -- bun.lock
    if git diff --cached --quiet; then
      echo "changed=false" >> "$GITHUB_OUTPUT"
      exit 0
    fi
    bun run format:check
    git diff --cached --check
    git config user.name 'github-actions[bot]'
    git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
    git commit -m 'style: apply automatic formatting and safe lint fixes'
    echo "changed=true" >> "$GITHUB_OUTPUT"
    ;;
  apply-patch)
    expected_sha=$2
    patch=$3
    [[ "$(git rev-parse HEAD)" == "$expected_sha" ]]
    [[ -z "$(git status --porcelain)" ]]
    git apply --index --binary "$patch"
    git diff --cached --quiet -- bun.lock
    git diff --cached --check
    git diff --cached --quiet --diff-filter=ACDRT -- .
    git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' commit -m 'style: apply automatic formatting and safe lint fixes'
    ;;
  push)
    expected_sha=$2
    head_ref=$3
    ref="refs/heads/$head_ref"
    [[ "$head_ref" != main ]]
    git check-ref-format "$ref"
    commit=$(git rev-parse HEAD)
    # The explicit lease makes the remote update atomic; the single-parent
    # invariant ensures the lease can never authorize a non-fast-forward.
    [[ "$(git rev-list --parents -n 1 "$commit")" == "$commit $expected_sha" ]]
    git -c core.hooksPath=/dev/null push --force-with-lease="$ref:$expected_sha" origin "$commit:$ref"
    ;;
  require-current)
    if [[ "$2" == skipped || ( "$2" == success && "$3" == false ) ]]; then
      exit 0
    fi
    echo "::error::Automatic fixes changed this revision or failed; validate the current PR head instead."
    exit 1
    ;;
  *)
    exit 1
    ;;
esac
