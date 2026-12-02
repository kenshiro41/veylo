#!/usr/bin/env bash
set -euo pipefail

# Trusted default-branch checkout only. Provider tokens are never passed to
# candidate jobs; provider events merely wake the controller.
number=$1
event=$GITHUB_EVENT_NAME
payload=$GITHUB_EVENT_PATH
root=$(pwd)
repo="repos/$GITHUB_REPOSITORY"
uuid='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
sha_pattern='^[0-9a-f]{40}$'
circle_keys='e2e,a11y,visual,storybook,pwa,preview'
semaphore_keys='coverage,mutation,perf,code_analysis'

github() {
  gh api "$@"
}

circle() {
  : "${EXTERNAL_CIRCLE_TOKEN:?CircleCI token missing}"
  curl --fail --silent --show-error --max-time 30 -H "Circle-Token: $EXTERNAL_CIRCLE_TOKEN" \
    -H 'Content-Type: application/json' "$@" "https://circleci.com/api/v2/$endpoint"
}

semaphore() {
  : "${EXTERNAL_SEMAPHORE_TOKEN:?Semaphore token missing}"
  [[ "$EXTERNAL_SEMAPHORE_ORG" =~ ^[a-z0-9][a-z0-9-]*$ ]] || return 1
  [[ "$EXTERNAL_SEMAPHORE_PROJECT" =~ $uuid ]] || return 1
  curl --fail --silent --show-error --max-time 30 -H "Authorization: Token $EXTERNAL_SEMAPHORE_TOKEN" \
    -H 'Content-Type: application/json' "$@" "https://$EXTERNAL_SEMAPHORE_ORG.semaphoreci.com/api/v1alpha/$endpoint"
}

latest() {
  github --paginate "$repo/commits/$1/statuses?per_page=100" |
    jq -sce --arg context "$2" 'add | map(select(.context == $context and .creator.login == "github-actions[bot]")) | first // {}'
}

publish() {
  local sha=$1 context=$2 state=$3 description=$4
  jq -n --arg context "$context" --arg state "$state" --arg description "$description" \
    --arg url "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID" \
    '{context:$context,state:$state,description:$description,target_url:$url}' |
    github --method POST "$repo/statuses/$sha" --input - >/dev/null
}

# Only controller-owned pending records provide provider IDs.
cancel_one() {
  local record=$1 description id response workflow endpoint
  [[ "$(jq -r '.state' <<< "$record")" == pending ]] || return 0
  description=$(jq -r '.description // ""' <<< "$record")
  case "$description" in
    circle:*)
      id=${description#circle:}
      id=${id%%:*}
      [[ "$id" =~ $uuid ]] || return 0
      endpoint="pipeline/$id/workflow"
      response=$(circle) || return 1
      while IFS= read -r workflow; do
        [[ "$workflow" =~ $uuid ]] || continue
        endpoint="workflow/$workflow/cancel"
        circle -X POST >/dev/null || return 1
      done < <(jq -r '.items[] | select(.status == "running" or .status == "on_hold" or .status == "not_run") | .id' <<< "$response")
      ;;
    semaphore:*)
      id=${description#semaphore:}
      id=${id%%:*}
      [[ "$id" =~ $uuid ]] || return 0
      endpoint="plumber-workflows/$id/terminate"
      semaphore -X POST >/dev/null || return 1
      ;;
  esac
}

cancel_candidate() {
  local sha=$1 context record
  [[ "$sha" =~ $sha_pattern ]] || return 0
  for context in veylo/external-circleci veylo/external-semaphore veylo/release-circleci veylo/release-semaphore; do
    record=$(latest "$sha" "$context") || return 1
    if [[ "$(jq -r '.state' <<< "$record")" == pending ]]; then
      cancel_one "$record" || echo "::warning::Could not cancel previous $context"
      publish "$sha" "$context" failure "Superseded candidate"
    fi
  done
}

trigger_circle() {
  local branch_ref=$1 expected=$2 checks=$3 base_sha=$4 head_sha=$5 endpoint response id
  local browser=false storybook=false browser_checks executor story_executor mask="" value
  browser_checks=$(tr ',' '\n' <<< "$checks" | grep -vx storybook | paste -sd, -) || true
  [[ -z "$browser_checks" ]] || { browser=true; mask=b; }
  if [[ ",$checks," == *,storybook,* ]]; then storybook=true; mask="${mask}s"; fi
  [[ -n "$mask" ]] || return 1
  executor=${EXTERNAL_CIRCLE_BROWSER_EXECUTOR:-vm-arm-gen2}
  story_executor=${EXTERNAL_CIRCLE_STORYBOOK_EXECUTOR:-vm-arm-gen2}
  if [[ ",$checks," == *,visual,* ]]; then executor=vm-x64; fi
  for value in "$executor" "$story_executor"; do
    case "$value" in vm-x64|vm-x64-gen2|vm-arm-gen2|docker-x64-small|docker-x64-medium) ;; *) return 1 ;; esac
  done
  endpoint="project/gh/$GITHUB_REPOSITORY/pipeline"
  response=$(jq -n --arg branch "$branch_ref" --arg sha "$expected" --arg checks "$browser_checks" \
    --arg base "$base_sha" --arg head "$head_sha" --argjson browser "$browser" --argjson storybook "$storybook" \
    --arg executor "$executor" --arg story_executor "$story_executor" \
    '{branch:$branch,parameters:{external_checks:true,expected_sha:$sha,base_sha:$base,head_sha:$head,checks:$checks,run_browser:$browser,run_storybook:$storybook,browser_executor:$executor,storybook_executor:$story_executor}}' |
    circle -X POST --data-binary @-) || return 1
  id=$(jq -er '.id' <<< "$response") || return 1
  [[ "$id" =~ $uuid ]] || return 1
  echo "circle:$id:$mask"
}

trigger_semaphore() {
  local ref=$1 expected=$2 checks=$3 base_sha=$4 head_sha=$5 file=$6 endpoint response wf pipe
  endpoint="yaml"
  git show "$expected:$file" | jq -Rs '{yaml_definition:.}' | semaphore -X POST --data-binary @- >/dev/null || return 1
  endpoint="plumber-workflows"
  response=$(jq -n --arg project "$EXTERNAL_SEMAPHORE_PROJECT" --arg ref "$ref" --arg sha "$expected" \
    --arg checks "$checks" --arg base "$base_sha" --arg head "$head_sha" --arg file "$file" \
    '{project_id:$project,reference:$ref,commit_sha:$sha,pipeline_file:$file,parameters:{EXPECTED_SHA:$sha,BASE_SHA:$base,HEAD_SHA:$head,CHECKS:$checks}}' |
    semaphore -X POST --data-binary @-) || return 1
  wf=$(jq -er '.workflow_id' <<< "$response") || return 1
  pipe=$(jq -er '.pipeline_id' <<< "$response") || return 1
  [[ "$wf" =~ $uuid && "$pipe" =~ $uuid ]] || return 1
  echo "semaphore:$wf:$pipe"
}

# Output pending/success/failure; API errors propagate without success.
circle_state() {
  local description=$1 expected=$2 endpoint pipeline workflows workflow jobs status id mask
  local names=() name job_name workflow_id pending=false
  IFS=: read -r _ id mask <<< "$description"
  [[ "$id" =~ $uuid ]] || { echo failure; return; }
  case "$mask" in
    b) names=(external-browser) ;;
    s) names=(external-storybook) ;;
    bs) names=(external-browser external-storybook) ;;
    *) echo failure; return ;;
  esac
  endpoint="pipeline/$id"
  pipeline=$(circle) || return 1
  if ! jq -e --arg sha "$expected" --arg slug "gh/$GITHUB_REPOSITORY" \
    '.vcs.revision == $sha and .project_slug == $slug and (.errors | length) == 0' <<< "$pipeline" >/dev/null; then
    echo failure; return
  fi
  endpoint="pipeline/$id/workflow"
  workflows=$(circle) || return 1
  if ! jq -e --argjson expected "$(printf '%s\n' "${names[@]}" | jq -Rsc 'split("\n") | map(select(length>0))')" \
    '(.next_page_token == null or .next_page_token == "") and (.items | map(.name) | length == (unique | length)) and (.items | map(.name) - $expected | length == 0)' <<< "$workflows" >/dev/null; then
    echo failure; return
  fi
  for name in "${names[@]}"; do
    workflow=$(jq -c --arg name "$name" '.items[] | select(.name == $name)' <<< "$workflows") || return 1
    if [[ -z "$workflow" ]]; then pending=true; continue; fi
    status=$(jq -r '.status' <<< "$workflow")
    case "$status" in
      running|on_hold|not_run) pending=true ;;
      success)
        workflow_id=$(jq -er '.id' <<< "$workflow") || return 1
        [[ "$workflow_id" =~ $uuid ]] || { echo failure; return; }
        if [[ "$name" == external-browser ]]; then job_name=browser-checks; else job_name=storybook-checks; fi
        endpoint="workflow/$workflow_id/job"
        jobs=$(circle) || return 1
        if ! jq -e --arg job "$job_name" '(.next_page_token == null or .next_page_token == "") and (.items | length) == 1 and .items[0].name == $job and .items[0].status == "success"' <<< "$jobs" >/dev/null; then
          echo failure; return
        fi
        ;;
      *) echo failure; return ;;
    esac
  done
  if [[ "$pending" == true ]]; then echo pending; else echo success; fi
}

semaphore_state() {
  local description=$1 expected=$2 file=${3:-external-pr.yml} deadline=${4:-} endpoint wf pipe workflow pipeline detail
  local completed created observed created_at done_at
  IFS=: read -r _ wf pipe <<< "$description"
  [[ "$wf" =~ $uuid && "$pipe" =~ $uuid ]] || { echo failure; return; }
  endpoint="plumber-workflows/$wf"
  workflow=$(semaphore) || return 1
  if ! jq -e --arg sha "$expected" --arg project "$EXTERNAL_SEMAPHORE_PROJECT" --arg pipe "$pipe" \
    '.workflow.commit_sha == $sha and .workflow.project_id == $project and .workflow.initial_ppl_id == $pipe' <<< "$workflow" >/dev/null; then
    echo failure; return
  fi
  endpoint="pipelines/$pipe"
  pipeline=$(semaphore) || return 1
  if ! jq -e --arg sha "$expected" --arg project "$EXTERNAL_SEMAPHORE_PROJECT" --arg wf "$wf" --arg file "$file" \
    '.pipeline.commit_sha == $sha and .pipeline.project_id == $project and .pipeline.wf_id == $wf and .pipeline.yaml_file_name == $file' <<< "$pipeline" >/dev/null; then
    echo failure; return
  fi
  if [[ "$(jq -r '.pipeline.state | ascii_downcase' <<< "$pipeline")" != done ]]; then
    echo pending; return
  fi
  if [[ "$(jq -r '.pipeline.result | ascii_downcase' <<< "$pipeline")" != passed ]]; then
    echo failure; return
  fi
  # Weekly recovery may observe a valid terminal result long after the
  # deadline. Require provider timestamps, not notification arrival time.
  if [[ -n "$deadline" ]]; then
    [[ "$deadline" =~ ^[0-9]+$ ]] || return 1
    if ! jq -e '.pipeline.branch_name == "main"' <<< "$pipeline" >/dev/null; then
      echo failure; return
    fi
    created_at=$(jq -er '.pipeline.created_at | strings | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"))' <<< "$pipeline") || { echo failure; return; }
    done_at=$(jq -er '.pipeline.done_at | strings | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"))' <<< "$pipeline") || { echo failure; return; }
    created=$(date -u -d "$created_at" +%s) || { echo failure; return; }
    completed=$(date -u -d "$done_at" +%s) || { echo failure; return; }
    observed=$(date +%s)
    if (( created <= 0 || completed < created || completed > observed || completed > deadline )); then
      echo failure; return
    fi
  fi
  endpoint="pipelines/$pipe?detailed=true"
  detail=$(semaphore) || return 1
  if jq -e '(.blocks | length) == 1 and .blocks[0].name == "Quality" and (.blocks[0].jobs | length) == 1 and .blocks[0].jobs[0].name == "quality-checks" and .blocks[0].jobs[0].result == "PASSED"' <<< "$detail" >/dev/null; then
    echo success
  else
    echo failure
  fi
}

record_deadline() {
  local record=$1 created started
  created=$(jq -er '.created_at | strings | select(length > 0)' <<< "$record") || return 1
  started=$(date -d "$created" +%s) || return 1
  printf '%s\n' "$((started + 7200))"
}

record_state() {
  local record=$1 expected=$2 file=$3 now description state deadline
  deadline=$(record_deadline "$record") || return 1
  now=$(date +%s) || return 1
  description=$(jq -r '.description // ""' <<< "$record")

  # A weekly check is not a PR merge gate. Even after its deadline,
  # recover a verified result that actually completed on time.
  # PR/release candidates retain their strict observation deadline.
  if [[ "$file" == external-release.yml && "$description" == semaphore:* ]]; then
    state=$(semaphore_state "$description" "$expected" "$file" "$deadline") || {
      echo "::warning::Weekly Semaphore result unavailable" >&2
      state=pending
    }
    if [[ "$state" != pending ]]; then
      echo "$state"
      return
    fi
  fi
  if (( now > deadline )); then
    cancel_one "$record" >&2 || echo "::warning::Timeout cancellation failed" >&2
    echo failure
    return
  fi
  if [[ "$file" == external-release.yml ]]; then
    echo pending
    return
  fi
  case "$description" in
    circle:*) state=$(circle_state "$description" "$expected") || { echo "::warning::CircleCI result unavailable" >&2; echo pending; return; } ;;
    semaphore:*) state=$(semaphore_state "$description" "$expected" "$file") || { echo "::warning::Semaphore result unavailable" >&2; echo pending; return; } ;;
    *) state=pending ;;
  esac
  echo "$state"
}

prepare_generation() {
  local prefix=$1 generation=$2 context record prior
  record=$(latest "$merge" "veylo/$prefix-generation") || return 1
  prior=$(jq -r '.description // ""' <<< "$record") || return 1
  if [[ "$prior" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    if [[ "$prior" == "$generation" ]]; then
      [[ "$(jq -r '.state' <<< "$record")" == success ]] && return 0
      return 1
    fi
    if [[ "$(printf '%s\n' "$prior" "$generation" | sort -V | tail -1)" == "$prior" ]]; then return 2; fi
  fi
  for context in "veylo/$prefix-circleci" "veylo/$prefix-semaphore"; do
    record=$(latest "$merge" "$context") || return 1
    cancel_one "$record" || echo "::warning::Could not cancel previous attempt"
    publish "$merge" "$context" pending "Awaiting GitHub $generation" || return 1
  done
  publish "$merge" "veylo/$prefix-generation" success "$generation"
}

latest_candidate_run() {
  local workflow=$1
  github --paginate "$repo/actions/workflows/$workflow/runs?event=pull_request&head_sha=$head&per_page=100" |
    jq -sc --argjson number "$number" --arg base "$base" --arg head "$head" \
      '[.[].workflow_runs[] | select(any(.pull_requests[]?; .number == $number and .base.sha == $base and .head.sha == $head))] | sort_by(.run_number,.run_attempt) | last // null'
}

run_is_latest() {
  local workflow=$1 run_id=$2 run_attempt=$3 sequence=$4 candidate
  candidate=$(latest_candidate_run "$workflow") || return 1
  jq -e --arg id "$run_id" --arg attempt "$run_attempt" --arg sequence "$sequence" \
    '(.id|tostring) == $id and (.run_attempt|tostring) == $attempt and (.run_number|tostring) == $sequence' <<< "$candidate"
}

generation_current() {
  local prefix=$1 generation=$2 run_id run attempt sequence workflow
  [[ "$generation" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || return 1
  IFS=. read -r sequence attempt run_id <<< "$generation"
  run=$(github "$repo/actions/runs/$run_id") || return 1
  [[ "$(jq -r '.run_number' <<< "$run")" == "$sequence" &&
     "$(jq -r '.run_attempt' <<< "$run")" == "$attempt" ]] || return 1
  if [[ "$prefix" == external ]]; then workflow=pr-tests.yml; else workflow=release-candidate.yml; fi
  [[ "$(jq -r '.path' <<< "$run")" == ".github/workflows/$workflow" ]] || return 1
  [[ "$(jq -r '.status' <<< "$run")" == completed && "$(jq -r '.conclusion' <<< "$run")" == success ]] || return 1
  run_is_latest "$workflow" "$run_id" "$attempt" "$sequence"
}

reconcile() {
  local context failed=0
  for context in veylo/external-circleci veylo/external-semaphore veylo/release-circleci veylo/release-semaphore; do
    reconcile_provider "$context" || failed=1
  done
  return "$failed"
}

reconcile_provider() {
  local context=$1 record description state current prefix generation newest
  record=$(latest "$merge" "$context") || return 1
  [[ "$(jq -r '.state' <<< "$record")" == pending ]] || return 0
  description=$(jq -r '.description // ""' <<< "$record") || return 1
  state=$(record_state "$record" "$merge" external-pr.yml) || return 1
  [[ "$state" != pending ]] || return 0
  current=$(github "$repo/pulls/$number") || return 1
  [[ "$(jq -r '.state' <<< "$current")" == open && "$(jq -r '.merge_commit_sha' <<< "$current")" == "$merge" ]] || return 0
  prefix=${context#veylo/}
  prefix=${prefix%-*}
  generation=$(latest "$merge" "veylo/$prefix-generation" | jq -r '.description // ""') || return 1
  if [[ "$state" == success ]] && ! generation_current "$prefix" "$generation" >/dev/null; then
    echo "::warning::Current GitHub generation could not be verified"
    return 1
  fi
  newest=$(latest "$merge" "$context") || return 1
  [[ "$(jq -r '.id' <<< "$newest")" == "$(jq -r '.id' <<< "$record")" ]] || return 0
  if [[ "$state" == failure && "$description" == "Awaiting GitHub "* ]]; then
    publish_awaiting_timeout "$context" "$description"
  else
    publish "$merge" "$context" "$state" "$description"
  fi
}

weekly_reconcile() {
  local sha=$1 record state description
  [[ "$sha" =~ $sha_pattern ]] || return 1
  record=$(latest "$sha" veylo/weekly-semaphore)
  [[ "$(jq -r '.state' <<< "$record")" == pending ]] || return 0
  description=$(jq -r '.description // ""' <<< "$record")
  state=$(record_state "$record" "$sha" external-release.yml) || return 1
  [[ "$state" != pending ]] || return 0
  publish "$sha" veylo/weekly-semaphore "$state" "$description"
  [[ "$state" == success ]]
}

weekly_dispatch() {
  local sha=$1 record
  record=$(latest "$sha" veylo/weekly-semaphore)
  if [[ "$(jq -r '.state' <<< "$record")" == pending ]]; then
    weekly_reconcile "$sha" || return 1
    record=$(latest "$sha" veylo/weekly-semaphore)
    [[ "$(jq -r '.state' <<< "$record")" != pending ]] || return 0
  fi
  publish "$sha" veylo/weekly-semaphore pending "Dispatching weekly checks"
  if record=$(trigger_semaphore refs/heads/main "$sha" mutation,perf,code_analysis "" "" ".semaphore/external-release.yml"); then
    publish "$sha" veylo/weekly-semaphore pending "$record"
    weekly_reconcile "$sha"
  else
    publish "$sha" veylo/weekly-semaphore failure "Weekly dispatch failed"
    return 1
  fi
}

select_checks() {
  local directory selection key
  git fetch --no-tags origin "+refs/pull/$number/merge:refs/veylo/external/$number" || return 1
  [[ "$(git rev-parse "refs/veylo/external/$number")" == "$merge" ]] || return 1
  [[ "$(git rev-parse "$merge^1")" == "$base" && "$(git rev-parse "$merge^2")" == "$head" ]] || return 1
  directory=$(mktemp -d) || return 1
  # No candidate files are checked out, and no PR code or hooks are run.
  git -c core.hooksPath=/dev/null worktree add --no-checkout --detach "$directory" "$merge" || { rmdir "$directory"; return 1; }
  selection=$(cd "$directory" && GITHUB_RUN_ATTEMPT="$attempt" bash "$root/.github/ci/check-paths.sh" "$base" "$head") || {
    git worktree remove --force "$directory"
    return 1
  }
  git worktree remove --force "$directory" || return 1
  for key in e2e a11y visual storybook pwa preview coverage mutation perf code_analysis; do
    [[ "$(grep -Ec "^${key}=(true|false)$" <<< "$selection")" == 1 ]] || return 1
  done
  printf '%s\n' "$selection"
}

# Each provider's required status is its durable dispatch record. The
# generation marker is published only after both records are invalidated.
provider_record_valid() {
  local provider=$1 description=$2 kind provider_id detail
  IFS=: read -r kind provider_id detail <<< "$description"
  [[ "$provider_id" =~ $uuid ]] || return 1
  case "$provider:$kind" in
    circleci:circle) [[ "$detail" =~ ^(b|s|bs)$ ]] ;;
    semaphore:semaphore) [[ "$detail" =~ $uuid ]] ;;
    *) return 1 ;;
  esac
}

publish_awaiting_timeout() {
  local context=$1 description=$2
  echo "::error::$context expired before dispatch; prepare the next GitHub attempt" >&2
  publish "$merge" "$context" failure "Timed out: $description; prepare retry"
}

dispatch_plan() {
  local prefix=$1 generation=$2 provider context record state description deadline now failed=0
  for provider in circleci semaphore; do
    context="veylo/$prefix-$provider"
    if ! record=$(latest "$merge" "$context"); then
      failed=1
      continue
    fi
    state=$(jq -r '.state // ""' <<< "$record") || return 1
    description=$(jq -r '.description // ""' <<< "$record") || return 1
    if [[ "$state" == pending && "$description" == "Awaiting GitHub $generation" ]]; then
      deadline=$(record_deadline "$record") || { failed=1; continue; }
      now=$(date +%s) || { failed=1; continue; }
      if (( now > deadline )); then
        publish_awaiting_timeout "$context" "$description" || failed=1
        failed=1
        continue
      fi
      # Carry the original deadline through candidate selection; never renew
      # it merely because the controller is handling a later event.
      printf '%s:%s\n' "$provider" "$deadline"
    elif [[ "$state" == pending && "$description" == "Dispatching $generation" ]]; then
      # A POST may already have reached the provider. Never repeat it merely
      # because its response or the subsequent status write was lost.
      echo "::error::$context dispatch outcome unknown; inspect the provider before retry" >&2
      publish "$merge" "$context" failure "Dispatch outcome unknown $generation; verify provider before retry" || failed=1
      failed=1
    elif [[ "$state" == failure || "$state" == error ]]; then
      if [[ "$description" == "Dispatch outcome unknown $generation; verify provider before retry" ||
            "$description" == "Dispatching $generation" ||
            "$description" == "Timed out: Awaiting GitHub $generation; prepare retry" ||
            "$description" == "Awaiting GitHub $generation" ]]; then failed=1; fi
    elif [[ "$state" == success && "$description" == "No applicable checks" ]] ||
         { [[ "$state" == pending || "$state" == success ]] && provider_record_valid "$provider" "$description"; }; then
      continue
    else
      echo "::error::Invalid $context dispatch record for $generation" >&2
      # Missing or unrecognizable records cannot authorize a launch.
      if [[ "$state" == success ]]; then
        publish "$merge" "$context" failure "Invalid dispatch record $generation" || failed=1
      fi
      failed=1
    fi
  done
  return "$failed"
}

dispatch_one() {
  local prefix=$1 generation=$2 selection=$3 provider=$4 deadline=$5 context key record requested now
  context="veylo/$prefix-$provider"
  case "$provider" in
    circleci) key=$circle_keys ;;
    semaphore) key=$semaphore_keys ;;
    *) return 1 ;;
  esac
  requested=$(tr ',' '\n' <<< "$key" | while IFS= read -r key; do
    if grep -Fxq "$key=true" <<< "$selection"; then echo "$key"; fi
  done | paste -sd, -) || return 1
  [[ "$deadline" =~ ^[0-9]+$ ]] || return 1
  now=$(date +%s) || return 1
  if (( now > deadline )); then
    publish_awaiting_timeout "$context" "Awaiting GitHub $generation" || return 1
    return 1
  fi
  if [[ -z "$requested" ]]; then
    publish "$merge" "$context" success "No applicable checks"
    return
  fi
  if [[ "$trusted" != true ]]; then
    publish "$merge" "$context" failure "External checks require trusted candidate" || return 1
    return 1
  fi
  # Persist intent before the non-idempotent provider request. If persisting
  # the returned ID fails, recovery will observe either that ID or the intent.
  publish "$merge" "$context" pending "Dispatching $generation" || return 1
  if [[ "$provider" == circleci ]]; then
    if record=$(trigger_circle "pull/$number/merge" "$merge" "$requested" "$base" "$head"); then
      publish "$merge" "$context" pending "$record"
      return
    fi
  elif record=$(trigger_semaphore "refs/pull/$number" "$merge" "$requested" "$base" "$head" ".semaphore/external-pr.yml"); then
    publish "$merge" "$context" pending "$record"
    return
  fi
  publish "$merge" "$context" failure "Dispatch outcome unknown $generation; verify provider before retry" || return 1
  return 1
}

dispatch() {
  local prefix=$1 generation=$2 selection=$3 entry provider deadline failed=0
  shift 3
  for entry in "$@"; do
    IFS=: read -r provider deadline <<< "$entry"
    dispatch_one "$prefix" "$generation" "$selection" "$provider" "$deadline" || failed=1
  done
  return "$failed"
}

main() {
  case "$number" in
    weekly)
      [[ "$event" == schedule ]]
      weekly_dispatch "$(git rev-parse HEAD)"
      return
      ;;
    weekly:*)
      weekly_reconcile "${number#weekly:}"
      return
      ;;
  esac
  # Lifecycle events arrive via an unprivileged relay; re-read the PR before
  # cancelling a recorded candidate, never execute relay content.
  if [[ "$number" == lifecycle:* ]]; then
    IFS=: read -r _ number previous_head <<< "$number"
    [[ "$number" =~ ^[1-9][0-9]*$ && "$previous_head" =~ $sha_pattern ]] || return 1
    pr=$(github "$repo/pulls/$number")
    previous=$(latest "$previous_head" "veylo/external-candidate/$number" | jq -r '.description // ""')
    if [[ "$previous" != "$(jq -r '.merge_commit_sha // ""' <<< "$pr")" || "$(jq -r '.state' <<< "$pr")" != open ]]; then
      cancel_candidate "$previous"
    fi
    return
  fi
  [[ "$number" =~ ^[1-9][0-9]*$ ]]
  pr=$(github "$repo/pulls/$number")
  head=$(jq -er '.head.sha' <<< "$pr")
  base=$(jq -er '.base.sha' <<< "$pr")
  merge=$(jq -r '.merge_commit_sha // ""' <<< "$pr")
  [[ "$head" =~ $sha_pattern && "$base" =~ $sha_pattern ]]
  tracker="veylo/external-candidate/$number"
  [[ "$(jq -r '.state' <<< "$pr")" == open ]] || return 0
  [[ "$merge" =~ $sha_pattern ]] || { echo "::warning::No merge candidate"; return 1; }
  if [[ "$event" == workflow_dispatch ]]; then
    local retry
    retry=$(jq -r '.inputs.prepare_retry // ""' "$payload") || return 1
    if [[ -n "$retry" ]]; then
      prepare_retry "$retry"
      return
    fi
    # Recover both prefixes independently, including after an API or dispatch
    # failure. Run the final provider reconciliation even if either failed.
    local failed=0
    recover_run pr-tests.yml || failed=1
    if jq -e '.labels | any(.name == "release-candidate")' <<< "$pr" >/dev/null; then
      recover_run release-candidate.yml || failed=1
    fi
    reconcile || failed=1
    return "$failed"
  fi
  if [[ "$event" != workflow_run ]]; then
    reconcile
    return
  fi
  local candidate failed=0
  candidate=$(jq -ce '.workflow_run' "$payload") || return 1
  handle_run "$candidate" || failed=1
  reconcile || failed=1
  return "$failed"
}

# A trusted operator can invalidate the old results *before* requesting a
# native rerun. No Actions write token or extra provider dispatch is needed.
# The expected current run ID and attempt prevent preparing a moving target.
prepare_retry() {
  local request=$1 id attempt run sequence prefix workflow generation current
  [[ "$request" =~ ^[1-9][0-9]*\.[1-9][0-9]*$ ]] || return 1
  IFS=. read -r id attempt <<< "$request"
  run=$(github "$repo/actions/runs/$id") || return 1
  jq -e --arg id "$id" --arg attempt "$attempt" --argjson number "$number" --arg head "$head" --arg base "$base" --arg merge "$merge" '
    (.id|tostring) == $id and (.run_attempt|tostring) == $attempt and
    .event == "pull_request" and .status == "completed" and
    (.head_sha == $head or .head_sha == $merge) and
    (.pull_requests | length == 1 and .[0].number == $number and .[0].head.sha == $head and .[0].base.sha == $base)
  ' <<< "$run" >/dev/null || return 1
  case "$(jq -r '.path' <<< "$run")" in
    .github/workflows/pr-tests.yml) prefix=external; workflow=pr-tests.yml ;;
    .github/workflows/release-candidate.yml)
      jq -e '.labels | any(.name == "release-candidate")' <<< "$pr" >/dev/null || return 1
      prefix=release; workflow=release-candidate.yml
      ;;
    *) return 1 ;;
  esac
  sequence=$(jq -er '.run_number' <<< "$run") || return 1
  [[ "$sequence" =~ ^[1-9][0-9]*$ && ${#attempt} -le 8 ]] || return 1
  run_is_latest "$workflow" "$id" "$attempt" "$sequence" >/dev/null || return 1
  current=$(github "$repo/pulls/$number") || return 1
  jq -e --arg head "$head" --arg base "$base" --arg merge "$merge" '
    .state == "open" and .head.sha == $head and .base.sha == $base and .merge_commit_sha == $merge
  ' <<< "$current" >/dev/null || return 1
  generation="$sequence.$((attempt + 1)).$id"
  prepare_generation "$prefix" "$generation" || return 1
  echo "::notice::Prepared $prefix generation $generation. Rerun GitHub run $id only after this controller succeeds."
}

recover_run() {
  local workflow=$1 candidate
  candidate=$(latest_candidate_run "$workflow") || return 1
  [[ "$candidate" != null ]] || return 0
  handle_run "$candidate"
}

handle_run() {
  local run=$1 live attempt run_number id trusted prefix generation workflow previous result context provider record selection providers
  local -a ready_providers
  [[ "$(jq -r '.event' <<< "$run")" == pull_request ]] || return 1
  [[ "$(jq -r '.head_sha' <<< "$run")" == "$head" || "$(jq -r '.head_sha' <<< "$run")" == "$merge" ]] || return 0
  jq -e --argjson number "$number" --arg head "$head" --arg base "$base" \
    '.pull_requests | length == 1 and .[0].number == $number and .[0].head.sha == $head and .[0].base.sha == $base' <<< "$run" >/dev/null || return 0
  attempt=$(jq -er '.run_attempt' <<< "$run") || return 1
  run_number=$(jq -er '.run_number' <<< "$run") || return 1
  id=$(jq -er '.id' <<< "$run") || return 1
  [[ "$attempt" =~ ^[1-9][0-9]*$ && "$run_number" =~ ^[1-9][0-9]*$ && "$id" =~ ^[1-9][0-9]*$ ]] || return 1
  live=$(github "$repo/actions/runs/$id") || return 1
  [[ "$(jq -r '.run_attempt' <<< "$live")" == "$attempt" ]] || return 0
  [[ "$(jq -r '.run_number' <<< "$live")" == "$run_number" && "$(jq -r '.path' <<< "$live")" == "$(jq -r '.path' <<< "$run")" ]] || return 1
  trusted=$(jq -er --arg repo "$GITHUB_REPOSITORY" '(.head.repo.full_name == $repo and .user.login != "dependabot[bot]") | tostring' <<< "$pr") || return 1
  prefix=external
  case "$(jq -r '.path' <<< "$run")" in
    ".github/workflows/pr-tests.yml") ;;
    ".github/workflows/release-candidate.yml")
      jq -e '.labels | any(.name == "release-candidate")' <<< "$pr" >/dev/null || return 0
      prefix=release
      ;;
    *) return 1 ;;
  esac
  generation="$run_number.$attempt.$id"
  workflow=$(jq -er '.path | split("/") | last' <<< "$run") || return 1
  # Out-of-order events must not invalidate the latest run's statuses, even
  # when its preparation has not yet published a generation marker.
  run_is_latest "$workflow" "$id" "$attempt" "$run_number" >/dev/null || {
    echo "::warning::Workflow run is stale or could not be verified"
    return 1
  }
  if [[ "$trusted" == true ]]; then
    previous=$(latest "$head" "$tracker" | jq -r '.description // ""') || return 1
    if [[ "$previous" != "$merge" ]]; then
      cancel_candidate "$previous" || echo "::warning::Could not locate or cancel previous candidate"
      publish "$head" "$tracker" success "$merge" || return 1
    fi
  fi
  result=0
  prepare_generation "$prefix" "$generation" || result=$?
  if [[ "$result" == 2 ]]; then return 0; fi
  [[ "$result" == 0 ]] || return 1
  [[ "$(jq -r '.status' <<< "$live")" == completed ]] || return 0
  if [[ "$(jq -r '.conclusion' <<< "$live")" != success ]]; then
    for provider in circleci semaphore; do
      context="veylo/$prefix-$provider"
      if record=$(latest "$merge" "$context"); then
        cancel_one "$record" || echo "::warning::Could not cancel failed generation"
      else
        echo "::warning::Could not read $context"
      fi
      publish "$merge" "$context" failure "GitHub generation failed or cancelled" || echo "::warning::Could not invalidate $context"
    done
    return 1
  fi
  # Only providers with a durable, current-generation unstarted record are
  # eligible. This also recovers legacy partial dispatches with a success
  # marker written before either provider was launched.
  result=0
  providers=$(dispatch_plan "$prefix" "$generation") || result=1
  [[ -n "$providers" ]] || return "$result"
  mapfile -t ready_providers <<< "$providers"
  if [[ "$prefix" == release ]]; then
    github "$repo/actions/runs/$id/attempts/$attempt/jobs?per_page=100" |
      jq -e '.jobs | any(.name == "release-github" and .conclusion == "success")' >/dev/null || return 1
    select_checks >/dev/null || return 1
    selection=$(printf '%s=true\n' e2e a11y visual storybook pwa preview coverage mutation perf code_analysis) || return 1
  else
    selection=$(select_checks) || return 1
  fi
  generation_current "$prefix" "$generation" >/dev/null || return 1
  dispatch "$prefix" "$generation" "$selection" "${ready_providers[@]}" || result=1
  return "$result"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main
fi
