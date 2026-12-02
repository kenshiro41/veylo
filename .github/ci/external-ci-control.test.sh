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
pipeline_state=done
pipeline_file=external-pr.yml
pipeline_branch=main
pipeline_created_at=""
pipeline_done_at=""
semaphore_unavailable=false
circle() {
  case "$endpoint" in
    "pipeline/$id") jq -n --arg sha "$actual" '{vcs:{revision:$sha},project_slug:"gh/example/project",errors:[]}' ;;
    "pipeline/$id/workflow") jq -n --arg id "$id" --arg state "$workflow_status" '{items:[{id:$id,name:"external-browser",status:$state}],next_page_token:null}' ;;
    "workflow/$id/job") jq -n --arg state "$job_status" '{items:[{name:"browser-checks",status:$state}],next_page_token:null}' ;;
    *) return 1 ;;
  esac
}
semaphore() {
  [[ "$semaphore_unavailable" == false ]] || return 1
  case "$endpoint" in
    "plumber-workflows/$id") jq -n --arg sha "$actual" --arg project "$project" --arg pipe "$pipe" '{workflow:{commit_sha:$sha,project_id:$project,initial_ppl_id:$pipe}}' ;;
    "pipelines/$pipe") jq -n --arg sha "$actual" --arg project "$project" --arg id "$id" --arg result "$pipeline_result" \
      --arg file "$pipeline_file" --arg state "$pipeline_state" --arg branch "$pipeline_branch" \
      --arg created "$pipeline_created_at" --arg done "$pipeline_done_at" \
      '{pipeline:{commit_sha:$sha,project_id:$project,wf_id:$id,yaml_file_name:$file,state:$state,result:$result,branch_name:$branch,created_at:$created,done_at:$done}}' ;;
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
dispatch_deadline=$(date -d '1 hour' +%s)
dispatch external 1.1 $'e2e=false\ncoverage=false' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/external-circleci|success|No applicable checks' "$tmp/status"
grep -Fq '|veylo/external-semaphore|success|No applicable checks' "$tmp/status"
: > "$tmp/status"
dispatch external 2.1 $'e2e=true\na11y=false\ncoverage=true' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"
expect "$(cat "$tmp/circle")" e2e
expect "$(cat "$tmp/semaphore")" coverage
grep -Fq "|veylo/external-circleci|pending|circle:$id:b" "$tmp/status"
grep -Fq "|veylo/external-semaphore|pending|semaphore:$id:$pipe" "$tmp/status"
rm "$tmp/circle" "$tmp/semaphore"
: > "$tmp/status"
trusted=false
if dispatch external 3.1 $'e2e=true\ncoverage=true' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"; then exit 1; fi
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/external-circleci|failure|External checks require trusted candidate' "$tmp/status"
grep -Fq '|veylo/external-semaphore|failure|External checks require trusted candidate' "$tmp/status"
trusted=true
trigger_circle() { return 1; }
: > "$tmp/status"
if dispatch external 4.1 $'e2e=true\ncoverage=false' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"; then exit 1; fi
grep -Fq '|veylo/external-circleci|failure|Dispatch outcome unknown 4.1; verify provider before retry' "$tmp/status"
# Simulate durable provider status writes and lost replies across controller
# invocations. A legacy success marker must not hide either unstarted provider.
(
  generation=5.1.50
  selection=$(printf '%s\n' e2e=true coverage=true)
  ledger="$tmp/dispatch-ledger"
  mkdir "$ledger"
  latest() { cat "$ledger/${2##*/}"; }
  publish() {
    if [[ "$2" == veylo/external-circleci && "$4" == circle:* && "$lose_id_write" == true ]]; then return 1; fi
    jq -cn --arg state "$3" --arg description "$4" --arg created "$created" \
      '{state:$state,description:$description,created_at:$created}' > "$ledger/${2##*/}"
  }
  trigger_circle() {
    echo circleci >> "$ledger/launches"
    [[ "$lose_response" == false ]] || return 1
    echo "circle:$id:b"
  }
  trigger_semaphore() { echo semaphore >> "$ledger/launches"; echo "semaphore:$id:$pipe"; }
  created=$(date -u +%FT%TZ)
  deadline=$(( $(date -d "$created" +%s) + 7200 ))
  reset_dispatch() {
    : > "$ledger/launches"
    lose_response=false
    lose_id_write=false
    publish "$merge" veylo/external-dispatch success "$generation"
    publish "$merge" veylo/external-circleci pending "Awaiting GitHub $generation"
    publish "$merge" veylo/external-semaphore pending "Awaiting GitHub $generation"
  }
  reset_dispatch
  expect "$(dispatch_plan external "$generation")" "$(printf '%s\n' "circleci:$deadline" "semaphore:$deadline")"
  # Stop after the first provider ID is recorded, then resume only the other.
  dispatch external "$generation" "$selection" "circleci:$deadline"
  expect "$(dispatch_plan external "$generation")" "semaphore:$deadline"
  dispatch external "$generation" "$selection" "semaphore:$deadline"
  expect "$(dispatch_plan external "$generation")" ""
  expect "$(cat "$ledger/launches")" "$(printf '%s\n' circleci semaphore)"

  # Stop after persisting intent (including before the POST): unknown is
  # deliberately blocked and only the definitely unstarted provider resumes.
  reset_dispatch
  publish "$merge" veylo/external-circleci pending "Dispatching $generation"
  if plan=$(dispatch_plan external "$generation"); then exit 1; fi
  expect "$plan" "semaphore:$deadline"
  dispatch external "$generation" "$selection" "semaphore:$deadline"
  if plan=$(dispatch_plan external "$generation"); then exit 1; fi
  expect "$plan" ""
  expect "$(cat "$ledger/launches")" semaphore
  jq -e '.state == "failure"' "$ledger/external-circleci" >/dev/null

  # Lost POST response: the other provider still starts, and neither is
  # launched again when the completed GitHub event is delivered twice.
  reset_dispatch
  lose_response=true
  if dispatch external "$generation" "$selection" "circleci:$deadline" "semaphore:$deadline"; then exit 1; fi
  if plan=$(dispatch_plan external "$generation"); then exit 1; fi
  expect "$plan" ""
  expect "$(cat "$ledger/launches")" "$(printf '%s\n' circleci semaphore)"

  # Successful POST but failed ID persistence leaves the intent durable.
  reset_dispatch
  lose_id_write=true
  if dispatch external "$generation" "$selection" "circleci:$deadline" "semaphore:$deadline"; then exit 1; fi
  if plan=$(dispatch_plan external "$generation"); then exit 1; fi
  expect "$plan" ""
  expect "$(cat "$ledger/launches")" "$(printf '%s\n' circleci semaphore)"
)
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
# A 40-minute weekly run is pending at the 30-minute observation, but
# must succeed if a missing notification is recovered the next day.
(
  now=$(date +%s)
  weekly_record() {
    jq -n --arg id "$id" --arg pipe "$pipe" --arg created "$(date -u -d "@$1" +%FT%TZ)" \
      '{description:("semaphore:"+$id+":"+$pipe),state:"pending",created_at:$created}'
  }
  weekly_started=$((now - 30*60))
  weekly=$(weekly_record "$weekly_started")
  pipeline_file=external-release.yml
  pipeline_state=running
  pipeline_created_at=$(date -u -d "@$weekly_started" +%FT%TZ)
  latest() { printf '%s\n' "$weekly"; }
  : > "$tmp/status"
  weekly_reconcile "$merge"
  [[ ! -s "$tmp/status" ]]

  weekly_started=$((now - 24*60*60))
  weekly=$(weekly_record "$weekly_started")
  # Match Semaphore's documented fractional-second UTC timestamps.
  pipeline_created_at=$(date -u -d "@$weekly_started" '+%F %T.000000Z')
  pipeline_done_at=$(date -u -d "@$((weekly_started + 40*60))" '+%F %T.000000Z')
  pipeline_state=done
  : > "$tmp/status"
  rm -f "$tmp/cancel"
  weekly_reconcile "$merge"
  grep -Fq '|veylo/weekly-semaphore|success|semaphore:' "$tmp/status"
  [[ ! -e "$tmp/cancel" ]]

  # An on-time terminal failure stays failure, and a late success cannot pass.
  pipeline_result=failed
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  pipeline_result=passed
  good_done_at=$pipeline_done_at
  pipeline_done_at=$(date -u -d "@$((weekly_started + 121*60))" +%FT%TZ)
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  pipeline_done_at=""
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  pipeline_done_at=$good_done_at
  pipeline_branch=other
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  pipeline_branch=main
  actual=$head
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  actual=$merge
  pipeline_file=external-pr.yml
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  pipeline_file=external-release.yml

  # Still running or unavailable after deadline is fail-closed, even
  # if cancellation itself fails. Never extend a PR candidate deadline.
  pipeline_state=running
  rm -f "$tmp/cancel"
  : > "$tmp/status"
  if weekly_reconcile "$merge"; then exit 1; fi
  grep -Fq '|veylo/weekly-semaphore|failure|' "$tmp/status"
  [[ -f "$tmp/cancel" ]]
  pipeline_state=done
  semaphore_unavailable=true
  rm -f "$tmp/cancel"
  expect "$(record_state "$weekly" "$merge" external-release.yml)" failure
  [[ -f "$tmp/cancel" ]]
  semaphore_unavailable=false
  expect "$(record_state "$weekly" "$merge" external-pr.yml)" failure
)

# A native required check must reject an unprepared retry or prior success.
gate="$root/.github/ci/require-external-generation.sh"
if [[ ! -f "$gate" ]]; then
  gate="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/require-external-generation.sh"
fi
mkdir -p "$tmp/bin"
cat > "$tmp/bin/gh" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *'/statuses?'*) printf '%s\n' "$MOCK_STATUSES" ;;
  *'/runs?'*) printf '%s\n' "$MOCK_RUNS" ;;
  *) exit 1 ;;
esac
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
# Fresh first run can finish while the controller is queued. A previous
# run or any previous provider result must instead keep the native gate closed.
export GITHUB_RUN_ATTEMPT=1
export GITHUB_EVENT_PATH="$tmp/event"
jq -n --arg head "$head" --arg base "$base" '{pull_request:{number:1,head:{sha:$head},base:{sha:$base}}}' > "$GITHUB_EVENT_PATH"
export MOCK_RUNS
MOCK_RUNS=$(jq -n --arg head "$head" --arg base "$base" '{workflow_runs:[{id:10,run_number:1,run_attempt:1,pull_requests:[{number:1,head:{sha:$head},base:{sha:$base}}]}]}')
export MOCK_STATUSES='[]'
bash "$gate" external
bash "$gate" release
export MOCK_STATUSES='[{"context":"veylo/external-circleci","creator":{"login":"github-actions[bot]"},"state":"success","description":"No applicable checks"}]'
if bash "$gate" external; then exit 1; fi
export MOCK_STATUSES='[{"context":"veylo/external-circleci","creator":{"login":"github-actions[bot]"},"state":"pending","description":"Awaiting GitHub 1.1.10"}]'
bash "$gate" external
export MOCK_STATUSES='[]'
MOCK_RUNS=$(jq '.workflow_runs += [.workflow_runs[0] | .id=9 | .run_number=0]' <<< "$MOCK_RUNS")
if bash "$gate" external; then exit 1; fi
github() { printf '%s\n' "$MOCK_RUNS"; }
run_is_latest pr-tests.yml 10 1 1 >/dev/null
if run_is_latest pr-tests.yml 9 1 0 >/dev/null; then exit 1; fi
if run_is_latest pr-tests.yml 10 2 1 >/dev/null; then exit 1; fi
# Exercise the actual manual entry point with both workflows on one PR.
# External failure must not suppress release recovery or final reconciliation.
(
  number=1
  event=workflow_dispatch
  payload="$tmp/manual-event"
  printf '%s\n' '{}' > "$payload"
  make_run() {
    jq -cn --arg head "$head" --arg base "$base" --arg path "$1" --argjson id "$2" --arg conclusion "$3" \
      '{id:$id,run_number:$id,run_attempt:1,event:"pull_request",head_sha:$head,path:(".github/workflows/"+$path),status:"completed",conclusion:$conclusion,pull_requests:[{number:1,head:{sha:$head},base:{sha:$base}}]}'
  }
  external_run=$(make_run pr-tests.yml 10 failure)
  release_run=$(make_run release-candidate.yml 20 success)
  external_api_failed=false
  release_dispatched=false
  selection_failed=false
  github() {
    case "$*" in
      */pulls/1) jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" \
        '{state:"open",head:{sha:$head,repo:{full_name:"example/project"}},base:{sha:$base},merge_commit_sha:$merge,user:{login:"owner"},labels:[{name:"release-candidate"}]}' ;;
      *pr-tests.yml/runs\?*) [[ "$external_api_failed" == false ]] || return 1; jq -cn --argjson run "$external_run" '{workflow_runs:[$run]}' ;;
      *release-candidate.yml/runs\?*) jq -cn --argjson run "$release_run" '{workflow_runs:[$run]}' ;;
      */runs/10) printf '%s\n' "$external_run" ;;
      */runs/20) printf '%s\n' "$release_run" ;;
      */runs/20/attempts/1/jobs\?*) echo release-jobs >> "$tmp/manual"; echo '{"jobs":[{"name":"release-github","conclusion":"success"}]}' ;;
      *) return 1 ;;
    esac
  }
  latest() {
    case "$2" in
      veylo/external-candidate/1) jq -cn --arg merge "$merge" '{description:$merge}' ;;
      veylo/external-generation) echo '{"state":"success","description":"10.1.10"}' ;;
      veylo/release-generation) echo '{"state":"success","description":"20.1.20"}' ;;
      veylo/release-circleci|veylo/release-semaphore)
        if [[ "$release_dispatched" == true ]]; then echo '{"state":"success","description":"No applicable checks"}'
        else jq -cn --arg created "$(date -u +%FT%TZ)" '{state:"pending",description:"Awaiting GitHub 20.1.20",created_at:$created}'; fi ;;
      *) echo '{}' ;;
    esac
  }
  cancel_one() { return 0; }
  select_checks() { echo select >> "$tmp/manual"; [[ "$selection_failed" == false ]]; }
  dispatch() { echo "dispatch:$1:$2" >> "$tmp/manual"; }
  reconcile() { echo reconcile >> "$tmp/manual"; }
  : > "$tmp/manual"
  if main; then exit 1; fi
  expect "$(cat "$tmp/manual")" "$(printf '%s\n' release-jobs select dispatch:release:20.1.20 reconcile)"

  # A previously dispatched generation only needs the final reconciliation.
  release_dispatched=true
  : > "$tmp/manual"
  if main; then exit 1; fi
  expect "$(cat "$tmp/manual")" reconcile

  # A failed run-list request must not stop another prefix or reconciliation.
  external_api_failed=true
  release_dispatched=false
  : > "$tmp/manual"
  if main; then exit 1; fi
  expect "$(cat "$tmp/manual")" "$(printf '%s\n' release-jobs select dispatch:release:20.1.20 reconcile)"

  # Explicit error propagation is required even under an if/|| caller.
  selection_failed=true
  : > "$tmp/manual"
  if main; then exit 1; fi
  expect "$(cat "$tmp/manual")" "$(printf '%s\n' release-jobs select reconcile)"

  # The controller can prepare the next attempt before a native rerun.
  # The exact current run and candidate must be verified; preparation
  # must not call the provider dispatch or candidate selection paths.
  external_api_failed=false
  selection_failed=false
  payload="$tmp/retry-event"
  jq -cn '{inputs:{prepare_retry:"10.1"}}' > "$payload"
  : > "$tmp/manual"
  : > "$tmp/status"
  main
  [[ ! -s "$tmp/manual" ]]
  expect "$(cat "$tmp/status")" "$(printf '%s\n' \
    "$merge|veylo/external-circleci|pending|Awaiting GitHub 10.2.10" \
    "$merge|veylo/external-semaphore|pending|Awaiting GitHub 10.2.10" \
    "$merge|veylo/external-generation|success|10.2.10")"

  # Stale requests do not change statuses.
  jq -cn '{inputs:{prepare_retry:"10.2"}}' > "$payload"
  : > "$tmp/status"
  if main; then exit 1; fi
  [[ ! -s "$tmp/status" && ! -s "$tmp/manual" ]]

  # Release retries use their independent namespace.
  jq -cn '{inputs:{prepare_retry:"20.1"}}' > "$payload"
  main
  expect "$(cat "$tmp/status")" "$(printf '%s\n' \
    "$merge|veylo/release-circleci|pending|Awaiting GitHub 20.2.20" \
    "$merge|veylo/release-semaphore|pending|Awaiting GitHub 20.2.20" \
    "$merge|veylo/release-generation|success|20.2.20")"
  [[ ! -s "$tmp/manual" ]]
)
# Both event orders use the original Awaiting GitHub deadline. Exercise
# the actual main/handle_run/reconcile paths with persistent mock statuses.
(
  number=1
  payload="$tmp/deadline-event"
  printf '%s\n' '{}' > "$payload"
  ledger="$tmp/deadline-ledger"
  mkdir "$ledger"
  candidate_run=$(jq -cn --arg head "$head" --arg base "$base" \
    '{id:30,run_number:30,run_attempt:1,event:"pull_request",head_sha:$head,path:".github/workflows/pr-tests.yml",status:"completed",conclusion:"success",pull_requests:[{number:1,head:{sha:$head},base:{sha:$base}}]}')
  github() {
    case "$*" in
      */pulls/1) jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" \
        '{state:"open",head:{sha:$head,repo:{full_name:"example/project"}},base:{sha:$base},merge_commit_sha:$merge,user:{login:"owner"},labels:[]}' ;;
      *pr-tests.yml/runs\?*) jq -cn --argjson run "$candidate_run" '{workflow_runs:[$run]}' ;;
      */runs/30) printf '%s\n' "$candidate_run" ;;
      *) return 1 ;;
    esac
  }
  latest() {
    local file="$ledger/${2##*/}"
    if [[ -f "$file" ]]; then cat "$file"; else echo '{}'; fi
  }
  publish() {
    jq -cn --arg state "$3" --arg description "$4" --arg created "$created" \
      '{state:$state,description:$description,created_at:$created}' > "$ledger/${2##*/}"
  }
  select_checks() {
    printf '%s\n' e2e=true coverage=true
    if [[ "$expire_during_selection" == true ]]; then
      # The date stub uses a shared clock so selection can advance time
      # even when called in a command substitution.
      printf '%s\n' "$((clock + 7201))" > "$ledger/clock"
    fi
  }
  cancel_one() { return 0; }
  circle_state() { echo pending; }
  semaphore_state() { echo pending; }
  provider_id=$id
  trigger_circle() { echo circleci >> "$ledger/launches"; echo "circle:$provider_id:b"; }
  trigger_semaphore() { echo semaphore >> "$ledger/launches"; echo "semaphore:$provider_id:$pipe"; }
  clock=$(date +%s)
  date() {
    if [[ "$*" == '+%s' ]]; then cat "$ledger/clock"; else command date "$@"; fi
  }
  reset_deadline() {
    local age=$1
    printf '%s\n' "$clock" > "$ledger/clock"
    created=$(command date -u -d "@$clock" +%FT%TZ)
    publish "$head" veylo/external-candidate/1 success "$merge"
    publish "$merge" veylo/external-generation success 30.1.30
    publish "$merge" veylo/external-semaphore success "No applicable checks"
    created=$(command date -u -d "@$((clock-age))" +%FT%TZ)
    publish "$merge" veylo/external-circleci pending "Awaiting GitHub 30.1.30"
    created=$(command date -u -d "@$clock" +%FT%TZ)
    : > "$ledger/launches"
    expire_during_selection=false
  }
  recover_candidate() {
    event=workflow_dispatch
    main
  }
  reconcile_candidate() {
    event=status
    main
  }

  for age in 3600 7200 7201 10800; do
    for order in recover-first reconcile-first; do
      reset_deadline "$age"
      if [[ "$order" == reconcile-first ]]; then reconcile_candidate; fi
      if (( age > 7200 )); then
        if recover_candidate; then exit 1; fi
        [[ ! -s "$ledger/launches" ]]
        jq -e '.state == "failure" and .description == "Timed out: Awaiting GitHub 30.1.30; prepare retry"' "$ledger/external-circleci" >/dev/null
      else
        recover_candidate
        expect "$(cat "$ledger/launches")" circleci
        jq -e '.state == "pending" and (.description | startswith("circle:"))' "$ledger/external-circleci" >/dev/null
      fi
      reconcile_candidate
      # A repeated notification cannot launch a second provider run.
      if (( age > 7200 )); then
        if recover_candidate; then exit 1; fi
        [[ ! -s "$ledger/launches" ]]
      else
        recover_candidate
        expect "$(cat "$ledger/launches")" circleci
      fi
    done
  done

  # The candidate was eligible at planning time, but expired during
  # selection. It must not receive a new pending record or a POST.
  reset_deadline 0
  expire_during_selection=true
  if recover_candidate; then exit 1; fi
  [[ ! -s "$ledger/launches" ]]
  jq -e '.state == "failure" and .description == "Timed out: Awaiting GitHub 30.1.30; prepare retry"' "$ledger/external-circleci" >/dev/null
)
echo "External controller contracts passed"
