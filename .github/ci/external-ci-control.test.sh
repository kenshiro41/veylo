#!/usr/bin/env bash
set -euo pipefail
export GITHUB_EVENT_NAME=workflow_dispatch GITHUB_EVENT_PATH=/dev/null
export GITHUB_REPOSITORY=example/project GITHUB_SERVER_URL=https://github.com GITHUB_RUN_ID=1
export EXTERNAL_SEMAPHORE_PROJECT=11111111-1111-1111-1111-111111111111
set -- 1
# Source trusted controller functions without making network requests.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/external-ci-control.sh"
merge=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
base=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
head=cccccccccccccccccccccccccccccccccccccccc
id=22222222-2222-2222-2222-222222222222
pipe=33333333-3333-3333-3333-333333333333
project=$EXTERNAL_SEMAPHORE_PROJECT
actual=$merge
workflow_status=success
job_status=success
pipeline_result=passed
circle() {
  case "$endpoint" in
    "pipeline/$id") jq -n --arg sha "$actual" '{vcs:{revision:$sha},project_slug:"gh/example/project",errors:[]}' ;;
    "pipeline/$id/workflow") jq -n --arg id "$id" --arg state "$workflow_status" '{items:[{id:$id,name:"external-browser",status:$state}],next_page_token:null}' ;;
    "workflow/$id/job") jq -n --arg state "$job_status" '{items:[{name:"browser-checks",status:$state}],next_page_token:null}' ;;
    *) return 1 ;;
  esac
}
semaphore() {
  case "$endpoint" in
    "plumber-workflows/$id") jq -n --arg sha "$actual" --arg project "$project" --arg pipe "$pipe" '{workflow:{commit_sha:$sha,project_id:$project,initial_ppl_id:$pipe}}' ;;
    "pipelines/$pipe") jq -n --arg sha "$actual" --arg project "$project" --arg id "$id" --arg result "$pipeline_result" '{pipeline:{commit_sha:$sha,project_id:$project,wf_id:$id,yaml_file_name:"external-pr.yml",state:"done",result:$result}}' ;;
    "pipelines/$pipe?detailed=true") jq -n '{blocks:[{name:"Quality",jobs:[{name:"quality-checks",result:"PASSED"}]}]}' ;;
    *) return 1 ;;
  esac
}
expect() {
  [[ "$1" == "$2" ]] || { printf 'expected %s, got %s\n' "$2" "$1" >&2; exit 1; }
}
expect "$(circle_state "circle:$id:b" "$merge")" success
workflow_status=running
expect "$(circle_state "circle:$id:b" "$merge")" pending
workflow_status=canceled
expect "$(circle_state "circle:$id:b" "$merge")" failure
workflow_status=success
job_status=failed
expect "$(circle_state "circle:$id:b" "$merge")" failure
job_status=success
expect "$(semaphore_state "semaphore:$id:$pipe" "$merge")" success
pipeline_result=failed
expect "$(semaphore_state "semaphore:$id:$pipe" "$merge")" failure
pipeline_result=passed
actual=$head
expect "$(circle_state "circle:$id:b" "$merge")" failure
expect "$(semaphore_state "semaphore:$id:$pipe" "$merge")" failure
actual=$merge
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The controller defaults to ARM for non-visual jobs, preserves the
# established Visual baseline, and honors explicit executor overrides.
(
  unset EXTERNAL_CIRCLE_BROWSER_EXECUTOR EXTERNAL_CIRCLE_STORYBOOK_EXECUTOR
  circle() {
    cat > "$tmp/circle-request"
    printf '%s\n' '{"id":"22222222-2222-2222-2222-222222222222"}'
  }
  expect "$(trigger_circle pull/1/merge "$merge" e2e,storybook "$base" "$head")" "circle:$id:bs"
  jq -e '.parameters | .browser_executor == "vm-arm-gen2" and .storybook_executor == "vm-arm-gen2" and .checks == "e2e" and .run_storybook' "$tmp/circle-request" >/dev/null
  expect "$(trigger_circle pull/1/merge "$merge" visual,storybook "$base" "$head")" "circle:$id:bs"
  jq -e '.parameters | .browser_executor == "vm-x64" and .storybook_executor == "vm-arm-gen2"' "$tmp/circle-request" >/dev/null
  export EXTERNAL_CIRCLE_BROWSER_EXECUTOR=vm-x64-gen2 EXTERNAL_CIRCLE_STORYBOOK_EXECUTOR=docker-x64-small
  expect "$(trigger_circle pull/1/merge "$merge" a11y,storybook "$base" "$head")" "circle:$id:bs"
  jq -e '.parameters | .browser_executor == "vm-x64-gen2" and .storybook_executor == "docker-x64-small"' "$tmp/circle-request" >/dev/null
)
latest() { echo '{}'; }
publish() { printf '%s|%s|%s|%s\n' "$@" >> "$tmp/status"; }
trigger_circle() { printf '%s\n' "$3" >> "$tmp/circle"; echo "circle:$id:b"; }
trigger_semaphore() { printf '%s\n' "$3" >> "$tmp/semaphore"; echo "semaphore:$id:$pipe"; }
trusted=true
dispatch external 1.1 $'e2e=false\ncoverage=false'
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/external-circleci|success|No applicable checks' "$tmp/status"
grep -Fq '|veylo/external-semaphore|success|No applicable checks' "$tmp/status"
: > "$tmp/status"
dispatch external 2.1 $'e2e=true\na11y=false\ncoverage=true'
expect "$(cat "$tmp/circle")" e2e
expect "$(cat "$tmp/semaphore")" coverage
grep -Fq "|veylo/external-circleci|pending|circle:$id:b" "$tmp/status"
grep -Fq "|veylo/external-semaphore|pending|semaphore:$id:$pipe" "$tmp/status"
rm "$tmp/circle" "$tmp/semaphore"
: > "$tmp/status"
trusted=false
if dispatch external 3.1 $'e2e=true\ncoverage=true'; then exit 1; fi
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/external-circleci|failure|External checks require trusted candidate' "$tmp/status"
grep -Fq '|veylo/external-semaphore|failure|External checks require trusted candidate' "$tmp/status"
trusted=true
trigger_circle() { return 1; }
: > "$tmp/status"
if dispatch external 4.1 $'e2e=true\ncoverage=false'; then exit 1; fi
grep -Fq '|veylo/external-circleci|failure|CircleCI dispatch failed' "$tmp/status"
# Expiry must work even when provider API credentials/quota are unavailable.
cancel_one() { echo cancel >> "$tmp/cancel"; return 1; }
circle_state() { echo query >> "$tmp/query"; return 1; }
expired=$(jq -n --arg id "$id" --arg created "$(date -u -d '3 hours ago' +%FT%TZ)" '{description:("circle:"+$id+":b"),state:"pending",created_at:$created}')
fresh=$(jq -n --arg id "$id" --arg created "$(date -u +%FT%TZ)" '{description:("circle:"+$id+":b"),state:"pending",created_at:$created}')
expect "$(record_state "$expired" "$merge" external-pr.yml)" failure
[[ -f "$tmp/cancel" && ! -e "$tmp/query" ]]
expect "$(record_state "$fresh" "$merge" external-pr.yml)" pending
[[ -f "$tmp/query" ]]
# Same-SHA attempt invalidation precedes the prepared marker and rejects old events.
prior_generation=1.1.10
latest() {
  if [[ "$2" == veylo/external-generation ]]; then
    jq -n --arg generation "$prior_generation" '{state:"success",description:$generation}'
  else
    echo '{}'
  fi
}
: > "$tmp/status"
prepare_generation external 1.2.10
expect "$(sed -n '1p' "$tmp/status")" "$merge|veylo/external-circleci|pending|Awaiting GitHub 1.2.10"
expect "$(sed -n '2p' "$tmp/status")" "$merge|veylo/external-semaphore|pending|Awaiting GitHub 1.2.10"
expect "$(sed -n '3p' "$tmp/status")" "$merge|veylo/external-generation|success|1.2.10"
prior_generation=1.2.10
: > "$tmp/status"
prepare_generation external 1.2.10
[[ ! -s "$tmp/status" ]]
result=0
prepare_generation external 1.1.10 || result=$?
expect "$result" 2
[[ ! -s "$tmp/status" ]]
# Weekly results and timeout use the same API verification path.
latest() { printf '%s\n' "$expired"; }
: > "$tmp/status"
if weekly_reconcile "$merge"; then exit 1; fi
grep -Fq '|veylo/weekly-semaphore|failure|' "$tmp/status"
# A native required check must reject a delayed controller and a prior attempt.
gate="$root/.github/ci/require-external-generation.sh"
if [[ ! -f "$gate" ]]; then
  gate="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/require-external-generation.sh"
fi
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$MOCK_STATUSES"
STUB
chmod +x "$tmp/bin/gh"
export PATH="$tmp/bin:$PATH"
export GITHUB_SHA="$merge" GITHUB_RUN_NUMBER=1 GITHUB_RUN_ATTEMPT=2 GITHUB_RUN_ID=10
export MOCK_STATUSES='[{"context":"veylo/external-generation","creator":{"login":"github-actions[bot]"},"state":"success","description":"1.1.10"}]'
if bash "$gate" external; then exit 1; fi
export MOCK_STATUSES='[{"context":"veylo/external-generation","creator":{"login":"github-actions[bot]"},"state":"success","description":"1.2.10"}]'
bash "$gate" external
export MOCK_STATUSES='[{"context":"veylo/external-generation","creator":{"login":"github-actions[bot]"},"state":"pending","description":"1.2.10"}]'
if bash "$gate" external; then exit 1; fi
echo "External controller contracts passed"
