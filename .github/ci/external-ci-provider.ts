import {
  array,
  decodeRun,
  object,
  requireCondition,
  sha,
  string,
  timestamp,
  uuid,
} from "./external-ci-api.ts";
import type {
  Api,
  Candidate,
  JsonObject,
  ProviderRun,
  Status,
  Verification,
} from "./external-ci-api.ts";

// Preparation may perform I/O, but the returned operation starts the provider
// POST immediately when invoked. No preparation or await belongs before that POST.
export type PreparedLaunch = () => Promise<ProviderRun>;

export function prepareCircle(api: Api, candidate: Candidate, checks: string[]): PreparedLaunch {
  const browserChecks = checks.filter((key) => key !== "storybook");
  const browser = browserChecks.length > 0;
  const storybook = checks.includes("storybook");
  requireCondition(browser || storybook, "No CircleCI checks");
  const path = "project/gh/" + api.repository + "/pipeline";
  const body = {
    branch: "pull/" + candidate.number + "/merge",
    parameters: {
      external_checks: true,
      expected_sha: candidate.merge,
      base_sha: candidate.base,
      head_sha: candidate.head,
      checks: browserChecks.join(","),
      run_browser: browser,
      run_storybook: storybook,
      browser_executor: checks.includes("visual") ? "vm-x64" : "vm-arm-gen2",
      storybook_executor: "vm-arm-gen2",
    },
  };
  return async () => {
    const result = object(await api.circle(path, body));
    return {
      provider: "circleci",
      id: uuid(result.id),
      mask: browser ? (storybook ? "bs" : "b") : "s",
    };
  };
}

export async function prepareSemaphore(
  api: Api,
  project: string,
  {
    candidateSha,
    checks,
    candidate,
  }: {
    candidateSha: string;
    checks: string[];
    candidate?: Candidate;
  },
): Promise<PreparedLaunch> {
  const file = candidate ? ".semaphore/external-pr.yml" : ".semaphore/external-release.yml";
  const body = {
    project_id: uuid(project),
    reference: candidate ? "refs/pull/" + candidate.number : "refs/heads/main",
    commit_sha: candidateSha,
    pipeline_file: file,
    parameters: {
      EXPECTED_SHA: candidateSha,
      BASE_SHA: candidate?.base ?? "",
      HEAD_SHA: candidate?.head ?? "",
      CHECKS: checks.join(","),
    },
  };
  await api.semaphore("yaml", {
    yaml_definition: api.git(["show", sha(candidateSha) + ":" + file]),
  });
  return async () => {
    const result = object(await api.semaphore("plumber-workflows", body));
    return {
      provider: "semaphore",
      workflow: uuid(result.workflow_id),
      pipeline: uuid(result.pipeline_id),
    };
  };
}

const active = new Set(["running", "on_hold", "not_run"]);
function completePage(response: JsonObject): boolean {
  return (
    response.next_page_token === null ||
    response.next_page_token === undefined ||
    response.next_page_token === ""
  );
}

export async function cancel(api: Api, status: Status): Promise<void> {
  if (status.state !== "pending") return;
  const run = decodeRun(status.description);
  if (run?.provider === "circleci") {
    const response = object(await api.circle("pipeline/" + run.id + "/workflow"));
    requireCondition(completePage(response), "Unexpected workflow pagination");
    for (const item of array(response.items).map(object)) {
      if (active.has(string(item.status)))
        await api.circle("workflow/" + uuid(item.id) + "/cancel", {});
    }
  } else if (run?.provider === "semaphore") {
    await api.semaphore("plumber-workflows/" + run.workflow + "/terminate", {});
  }
}

export async function circleState(
  api: Api,
  run: Extract<ProviderRun, { provider: "circleci" }>,
  expected: string,
): Promise<Verification> {
  const pipeline = object(await api.circle("pipeline/" + run.id));
  if (!circlePipelineMatches(api, pipeline, expected)) return "failure";
  const response = object(await api.circle("pipeline/" + run.id + "/workflow"));
  const workflows = array(response.items).map(object);
  const names = [
    ...(run.mask.includes("b") ? ["external-browser"] : []),
    ...(run.mask.includes("s") ? ["external-storybook"] : []),
  ];
  if (!completePage(response) || !circleWorkflowsMatch(workflows, names)) return "failure";
  let pending = false;
  for (const name of names) {
    const result = await circleWorkflowState(
      api,
      workflows.find((item) => item.name === name),
      name,
    );
    if (result === "failure") return "failure";
    if (result === "pending") pending = true;
  }
  return pending ? "pending" : "success";
}

function circlePipelineMatches(api: Api, pipeline: JsonObject, expected: string): boolean {
  return (
    object(pipeline.vcs).revision === expected &&
    pipeline.project_slug === "gh/" + api.repository &&
    array(pipeline.errors).length === 0
  );
}

function circleWorkflowsMatch(workflows: JsonObject[], names: string[]): boolean {
  const actual = workflows.map((workflow) => string(workflow.name));
  return new Set(actual).size === actual.length && actual.every((name) => names.includes(name));
}

async function circleWorkflowState(
  api: Api,
  workflow: JsonObject | undefined,
  name: string,
): Promise<Verification> {
  if (!workflow || active.has(string(workflow.status))) return "pending";
  if (workflow.status !== "success") return "failure";
  const jobs = object(await api.circle("workflow/" + uuid(workflow.id) + "/job"));
  const items = array(jobs.items).map(object);
  return completePage(jobs) &&
    items.length === 1 &&
    items[0].name === (name === "external-browser" ? "browser-checks" : "storybook-checks") &&
    items[0].status === "success"
    ? "success"
    : "failure";
}

export async function semaphoreState(
  api: Api,
  project: string,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
  { expected, weeklyDeadline }: { expected: string; weeklyDeadline?: number },
): Promise<Verification> {
  const workflow = object(
    object(await api.semaphore("plumber-workflows/" + run.workflow)).workflow,
  );
  if (
    workflow.commit_sha !== expected ||
    workflow.project_id !== project ||
    workflow.initial_ppl_id !== run.pipeline
  )
    return "failure";
  const pipeline = object(object(await api.semaphore("pipelines/" + run.pipeline)).pipeline);
  const file = weeklyDeadline === undefined ? "external-pr.yml" : "external-release.yml";
  if (!matchesSemaphorePipeline(pipeline, run, { expected, project, file })) return "failure";
  if (string(pipeline.state).toLowerCase() !== "done") return "pending";
  if (string(pipeline.result).toLowerCase() !== "passed") return "failure";
  if (weeklyDeadline !== undefined && !weeklyCompletionValid(api, pipeline, weeklyDeadline))
    return "failure";
  return semaphoreJobState(api, run.pipeline);
}

function matchesSemaphorePipeline(
  pipeline: JsonObject,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
  { expected, project, file }: { expected: string; project: string; file: string },
): boolean {
  return (
    pipeline.commit_sha === expected &&
    pipeline.project_id === project &&
    pipeline.wf_id === run.workflow &&
    pipeline.yaml_file_name === file
  );
}

function weeklyCompletionValid(api: Api, pipeline: JsonObject, deadline: number): boolean {
  try {
    const created = timestamp(pipeline.created_at);
    const done = timestamp(pipeline.done_at);
    return (
      pipeline.branch_name === "main" && done >= created && done <= api.now() && done <= deadline
    );
  } catch {
    return false;
  }
}

async function semaphoreJobState(api: Api, pipeline: string): Promise<Verification> {
  const detail = object(await api.semaphore("pipelines/" + pipeline + "?detailed=true"));
  const blocks = array(detail.blocks).map(object);
  if (blocks.length !== 1 || blocks[0].name !== "Quality") return "failure";
  const jobs = array(blocks[0].jobs).map(object);
  return jobs.length === 1 && jobs[0].name === "quality-checks" && jobs[0].result === "PASSED"
    ? "success"
    : "failure";
}
