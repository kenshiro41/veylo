#!/usr/bin/env bash
set -euo pipefail

prefix=$1
case "$prefix" in
  external) workflow=pr-tests.yml ;;
  release) workflow=release-candidate.yml ;;
  *) exit 1 ;;
esac
generation="$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT.$GITHUB_RUN_ID"
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$generation" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
# A prepared generation always invalidates the previous provider results first.
repo="repos/$GITHUB_REPOSITORY"
statuses=$(gh api --paginate "$repo/commits/$GITHUB_SHA/statuses?per_page=100")
if jq -se --arg context "veylo/$prefix-generation" --arg generation "$generation" \
  'add | map(select(.context == $context and .creator.login == "github-actions[bot]")) | first | .state == "success" and .description == $generation' <<< "$statuses" >/dev/null; then
  exit 0
fi

# A first run with no previous dispatch/result cannot reuse a success. The
# provider required statuses remain missing or pending until the controller
# handles completion. Never take this path for a retry or another run of the
# same candidate: its old provider success may still satisfy a static ruleset.
if [[ "$GITHUB_RUN_ATTEMPT" == 1 ]] && jq -se --arg prefix "veylo/$prefix-" --arg generation "$generation" '
  all(.[]; type == "array") and
  (add | all(.[]; if (.context | startswith($prefix)) then
    ((.context == ($prefix+"circleci") or .context == ($prefix+"semaphore")) and
     .creator.login == "github-actions[bot]" and .state == "pending" and
     .description == ("Awaiting GitHub "+$generation))
    else true end))
' <<< "$statuses" >/dev/null; then
  number=$(jq -er '.pull_request.number' "$GITHUB_EVENT_PATH")
  head=$(jq -er '.pull_request.head.sha' "$GITHUB_EVENT_PATH")
  base=$(jq -er '.pull_request.base.sha' "$GITHUB_EVENT_PATH")
  [[ "$number" =~ ^[1-9][0-9]*$ && "$head" =~ ^[0-9a-f]{40}$ && "$base" =~ ^[0-9a-f]{40}$ ]]
  runs=$(gh api --paginate "$repo/actions/workflows/$workflow/runs?event=pull_request&head_sha=$head&per_page=100")
  if jq -se --argjson number "$number" --arg base "$base" --arg head "$head" --arg id "$GITHUB_RUN_ID" --arg sequence "$GITHUB_RUN_NUMBER" '
    [.[].workflow_runs[] | select(any(.pull_requests[]?; .number == $number and .base.sha == $base and .head.sha == $head))] |
    length == 1 and (.[0] | (.id|tostring) == $id and (.run_number|tostring) == $sequence and .run_attempt == 1)
  ' <<< "$runs" >/dev/null; then
    echo "::notice::First candidate run: external required statuses remain blocked until the controller processes completion."
    exit 0
  fi
fi
echo "::error::External CI generation is not prepared; previous results may exist. Prepare the next attempt using External CI controller (PR number and prepare_retry=$GITHUB_RUN_ID.$GITHUB_RUN_ATTEMPT), then rerun this GitHub workflow."
exit 1
