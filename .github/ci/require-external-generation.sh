#!/usr/bin/env bash
set -euo pipefail

prefix=$1
case "$prefix" in external|release) ;; *) exit 1 ;; esac
generation="$GITHUB_RUN_NUMBER.$GITHUB_RUN_ATTEMPT.$GITHUB_RUN_ID"
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$generation" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
# Do not wait or reuse previous success. The trusted controller must have
# invalidated provider statuses for this exact attempt before this required
# GitHub check can succeed. A delayed or unavailable controller fails closed.
statuses=$(gh api --paginate "repos/$GITHUB_REPOSITORY/commits/$GITHUB_SHA/statuses?per_page=100")
if ! jq -se --arg context "veylo/$prefix-generation" --arg generation "$generation" \
  'add | map(select(.context == $context and .creator.login == "github-actions[bot]")) | first | .state == "success" and .description == $generation' <<< "$statuses" >/dev/null; then
  echo "::error::External CI generation is not prepared for this attempt; rerun PR tests after checking the controller."
  exit 1
fi
