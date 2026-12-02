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
# established Visual baseline, and keeps the versioned executor policy fixed.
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
  jq -e '.parameters | .browser_executor == "vm-arm-gen2" and .storybook_executor == "vm-arm-gen2"' "$tmp/circle-request" >/dev/null
)
latest() { echo '{}'; }
publish() { printf '%s|%s|%s|%s\n' "$@" >> "$tmp/status"; }
trigger_circle() { printf '%s\n' "$3" >> "$tmp/circle"; echo "circle:$id:b"; }
trigger_semaphore() { printf '%s\n' "$3" >> "$tmp/semaphore"; echo "semaphore:$id:$pipe"; }
trusted=true
candidate_current() { return 0; }
dispatch_deadline=$(date -d '1 hour' +%s)
dispatch external $'e2e=false\ncoverage=false' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/candidate-v1-external-circleci|success|No applicable checks' "$tmp/status"
grep -Fq '|veylo/candidate-v1-external-semaphore|success|No applicable checks' "$tmp/status"
: > "$tmp/status"
dispatch external $'e2e=true\na11y=false\ncoverage=true' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"
expect "$(cat "$tmp/circle")" e2e
expect "$(cat "$tmp/semaphore")" coverage
grep -Fq "|veylo/candidate-v1-external-circleci|pending|circle:$id:b" "$tmp/status"
grep -Fq "|veylo/candidate-v1-external-semaphore|pending|semaphore:$id:$pipe" "$tmp/status"
rm "$tmp/circle" "$tmp/semaphore"
: > "$tmp/status"
trusted=false
if dispatch external $'e2e=true\ncoverage=true' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"; then exit 1; fi
[[ ! -e "$tmp/circle" && ! -e "$tmp/semaphore" ]]
grep -Fq '|veylo/candidate-v1-external-circleci|failure|External checks require trusted candidate' "$tmp/status"
grep -Fq '|veylo/candidate-v1-external-semaphore|failure|External checks require trusted candidate' "$tmp/status"
trusted=true
trigger_circle() { return 1; }
: > "$tmp/status"
if dispatch external $'e2e=true\ncoverage=false' "circleci:$dispatch_deadline" "semaphore:$dispatch_deadline"; then exit 1; fi
grep -Fq '|veylo/candidate-v1-external-circleci|failure|Dispatch outcome unknown; verify provider before retry' "$tmp/status"
# Simulate durable provider status writes and lost replies across controller
# invocations. Neither provider may suppress recovery of the other.
(
  selection=$(printf '%s\n' e2e=true coverage=true)
  ledger="$tmp/dispatch-ledger"
  mkdir "$ledger"
  latest() { cat "$ledger/${2##*/}"; }
  publish() {
    if [[ "$2" == veylo/candidate-v1-external-circleci && "$4" == circle:* && "$lose_id_write" == true ]]; then return 1; fi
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
    publish "$merge" veylo/candidate-v1-external-circleci pending "Awaiting dispatch $deadline"
    publish "$merge" veylo/candidate-v1-external-semaphore pending "Awaiting dispatch $deadline"
  }
  reset_dispatch
  expect "$(dispatch_plan external "$deadline")" "$(printf '%s\n' "circleci:$deadline" "semaphore:$deadline")"
  # Stop after the first provider ID is recorded, then resume only the other.
  dispatch external "$selection" "circleci:$deadline"
  expect "$(dispatch_plan external "$deadline")" "semaphore:$deadline"
  dispatch external "$selection" "semaphore:$deadline"
  expect "$(dispatch_plan external "$deadline")" ""
  expect "$(cat "$ledger/launches")" "$(printf '%s\n' circleci semaphore)"

  # Stop after persisting intent (including before the POST): unknown is
  # deliberately blocked and only the definitely unstarted provider resumes.
  reset_dispatch
  publish "$merge" veylo/candidate-v1-external-circleci pending "Dispatching"
  if plan=$(dispatch_plan external "$deadline"); then exit 1; fi
  expect "$plan" "semaphore:$deadline"
  dispatch external "$selection" "semaphore:$deadline"
  if plan=$(dispatch_plan external "$deadline"); then exit 1; fi
  expect "$plan" ""
  expect "$(cat "$ledger/launches")" semaphore
  jq -e '.state == "failure"' "$ledger/candidate-v1-external-circleci" >/dev/null

  # Lost POST response: the other provider still starts, and neither is
  # launched again when the completed GitHub event is delivered twice.
  reset_dispatch
  lose_response=true
  if dispatch external "$selection" "circleci:$deadline" "semaphore:$deadline"; then exit 1; fi
  if plan=$(dispatch_plan external "$deadline"); then exit 1; fi
  expect "$plan" ""
  expect "$(cat "$ledger/launches")" "$(printf '%s\n' circleci semaphore)"

  # Successful POST but failed ID persistence leaves the intent durable.
  reset_dispatch
  lose_id_write=true
  if dispatch external "$selection" "circleci:$deadline" "semaphore:$deadline"; then exit 1; fi
  if plan=$(dispatch_plan external "$deadline"); then exit 1; fi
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

# Exercise real entry points with a durable ledger keyed by candidate and profile.
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/external-ci-control.sh"
(
  number=1
  event=workflow_dispatch
  payload="$tmp/candidate-event"
  printf '%s\n' '{}' > "$payload"
  ledger="$tmp/candidate-ledger"
  mkdir "$ledger"
  provider_id=$id
  make_run() {
    jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" --arg path "$1" --argjson id "$2" --argjson attempt "$3" --arg conclusion "$4" --arg updated "$(date -u +%FT%TZ)" '
      {id:$id,run_number:$id,run_attempt:$attempt,event:"pull_request",head_sha:$head,path:(".github/workflows/"+$path),display_title:((if $path == "pr-tests.yml" then "PR tests" else "Release candidate checks" end)+" ["+$merge+"]"),status:"completed",conclusion:$conclusion,updated_at:$updated,pull_requests:[{number:1,head:{sha:$head},base:{sha:$base}}]}'
  }
  external_run=$(make_run pr-tests.yml 10 1 success)
  release_run=$(make_run release-candidate.yml 20 1 success)
  github() {
    case "$*" in
      */pulls/1) jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" '{state:"open",head:{sha:$head,repo:{full_name:"example/project"}},base:{sha:$base},merge_commit_sha:$merge,user:{login:"owner"},labels:[{name:"release-candidate"}]}' ;;
      *pr-tests.yml/runs\?*) jq -cn --argjson run "$external_run" '{workflow_runs:[$run]}' ;;
      *release-candidate.yml/runs\?*) jq -cn --argjson run "$release_run" '{workflow_runs:[$run]}' ;;
      */runs/10|*/runs/11) printf '%s\n' "$external_run" ;;
      */runs/20) printf '%s\n' "$release_run" ;;
      */attempts/*/jobs\?*) echo '{"jobs":[{"name":"unit-tests","conclusion":"success"},{"name":"release-github","conclusion":"success"}]}' ;;
      *) return 1 ;;
    esac
  }
  latest() {
    local file="$ledger/$1-${2##*/}"
    if [[ -f "$file" ]]; then cat "$file"; else echo '{}'; fi
  }
  publish() {
    local next=1
    if [[ -f "$ledger/counter" ]]; then next=$(( $(cat "$ledger/counter") + 1 )); fi
    echo "$next" > "$ledger/counter"
    jq -cn --arg state "$3" --arg description "$4" --arg created "$(date -u +%FT%TZ)" --argjson id "$next" '{id:$id,state:$state,description:$description,created_at:$created}' > "$ledger/$1-${2##*/}"
  }
  select_checks() { printf '%s\n' e2e=true coverage=true; }
  cancel_one() { return 0; }
  circle_state() { echo success; }
  semaphore_state() { echo success; }
  trigger_circle() { echo circle >> "$ledger/launches"; echo "circle:$provider_id:b"; }
  trigger_semaphore() { echo semaphore >> "$ledger/launches"; echo "semaphore:$provider_id:$pipe"; }
  # Legacy success cannot satisfy a versioned candidate context.
  publish "$merge" veylo/external-circleci success "No applicable checks"
  main
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 4
  old=$(latest "$merge" veylo/candidate-v1-external-circleci)
  jq -e '.state == "success"' <<< "$old" >/dev/null
  external_run=$(make_run pr-tests.yml 10 2 success)
  main
  external_run=$(make_run pr-tests.yml 11 1 success)
  main
  external_run=$(make_run pr-tests.yml 11 2 failure)
  main
  external_run=$(make_run pr-tests.yml 11 3 cancelled)
  main
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 4
  expect "$(latest "$merge" veylo/candidate-v1-external-circleci)" "$old"
  event=workflow_run
  jq -cn --argjson run "$(make_run pr-tests.yml 11 1 success)" '{workflow_run:$run}' > "$payload"
  main
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 4
  event=workflow_dispatch
  retry="external-circleci:$merge:$(jq -r '.id' <<< "$old")"
  jq -cn --arg retry "$retry" '{inputs:{retry_external:$retry}}' > "$payload"
  main
  jq -e '.state == "pending" and (.description | startswith("Awaiting dispatch "))' <<< "$(latest "$merge" veylo/candidate-v1-external-circleci)" >/dev/null
  if main; then exit 1; fi
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 4
  printf '%s\n' '{}' > "$payload"
  external_run=$(make_run pr-tests.yml 11 4 success)
  main
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 5
  jq -e '.state == "success"' <<< "$(latest "$merge" veylo/candidate-v1-external-circleci)" >/dev/null
  merge=dddddddddddddddddddddddddddddddddddddddd
  # Old native runs do not identify the new synthetic SHA, even if parents match.
  if main; then exit 1; fi
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 5
  external_run=$(make_run pr-tests.yml 11 5 success)
  release_run=$(make_run release-candidate.yml 20 2 success)
  main
  expect "$(wc -l < "$ledger/launches" | tr -d ' ')" 9
)
# Both event orders use the original candidate dispatch deadline. Exercise
# the actual main/handle_run/reconcile paths with persistent mock statuses.
(
  number=1
  payload="$tmp/deadline-event"
  printf '%s\n' '{}' > "$payload"
  ledger="$tmp/deadline-ledger"
  mkdir "$ledger"
  candidate_run=$(jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" --arg updated "$(date -u +%FT%TZ)" \
    '{id:30,run_number:30,run_attempt:1,event:"pull_request",head_sha:$head,path:".github/workflows/pr-tests.yml",display_title:("PR tests ["+$merge+"]"),status:"completed",conclusion:"success",updated_at:$updated,pull_requests:[{number:1,head:{sha:$head},base:{sha:$base}}]}')
  github() {
    case "$*" in
      */pulls/1) jq -cn --arg head "$head" --arg base "$base" --arg merge "$merge" \
        '{state:"open",head:{sha:$head,repo:{full_name:"example/project"}},base:{sha:$base},merge_commit_sha:$merge,user:{login:"owner"},labels:[]}' ;;
      *pr-tests.yml/runs\?*) jq -cn --argjson run "$candidate_run" '{workflow_runs:[$run]}' ;;
      */runs/30) printf '%s\n' "$candidate_run" ;;
      */attempts/*/jobs\?*) echo '{"jobs":[{"name":"unit-tests","conclusion":"success"}]}' ;;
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
    publish "$merge" veylo/candidate-v1-external-semaphore success "No applicable checks"
    created=$(command date -u -d "@$((clock-age))" +%FT%TZ)
    publish "$merge" veylo/candidate-v1-external-circleci pending "Awaiting dispatch $((clock-age+7200))"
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
        jq -e '.state == "failure" and .description == "Timed out: Awaiting dispatch"' "$ledger/candidate-v1-external-circleci" >/dev/null
      else
        recover_candidate
        expect "$(cat "$ledger/launches")" circleci
        jq -e '.state == "pending" and (.description | startswith("circle:"))' "$ledger/candidate-v1-external-circleci" >/dev/null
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
  jq -e '.state == "failure" and .description == "Timed out: Awaiting dispatch"' "$ledger/candidate-v1-external-circleci" >/dev/null
)
echo "External controller contracts passed"
