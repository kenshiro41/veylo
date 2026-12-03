import {
  array,
  decodeRun,
  object,
  requireCondition,
  sha,
  string,
  timestamp,
  trace,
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

const active = new Set(["running", "on_hold", "not_run", "queued"]);

// Missing metadata can be an eventually consistent read, but any populated
// conflicting identity is a failure. Never accept missing evidence as success.
function identity(
  provider: ProviderRun["provider"],
  run: ProviderRun,
  field: string,
  actual: unknown,
  expected: string,
): Verification {
  if (actual === expected) return "success";
  const missing = actual === undefined || actual === null || actual === "";
  trace("identity-check", {
    provider,
    run,
    field,
    expected,
    actual:
      typeof actual === "string" &&
      (/^[0-9a-f-]{36,40}$/i.test(actual) ||
        actual === "external-pr.yml" ||
        actual === "external-release.yml")
        ? actual
        : undefined,
    classification: missing ? "metadata-pending" : "identity-mismatch",
  });
  return missing ? "pending" : "failure";
}

function evidence(results: Verification[]): Verification {
  return results.includes("failure")
    ? "failure"
    : results.includes("pending")
      ? "pending"
      : "success";
}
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
  const match = evidence([
    identity(
      "circleci",
      run,
      "vcs.revision",
      pipeline.vcs == null ? undefined : object(pipeline.vcs).revision,
      expected,
    ),
    identity("circleci", run, "project_slug", pipeline.project_slug, "gh/" + api.repository),
  ]);
  if (match !== "success") return match;
  if (array(pipeline.errors).length !== 0) {
    trace("pipeline-errors", { provider: "circleci", run, count: array(pipeline.errors).length });
    return "failure";
  }
  const response = object(await api.circle("pipeline/" + run.id + "/workflow"));
  const workflows = array(response.items).map(object);
  const names = [
    ...(run.mask.includes("b") ? ["external-browser"] : []),
    ...(run.mask.includes("s") ? ["external-storybook"] : []),
  ];
  trace("circle-workflows", {
    run,
    expected,
    expectedCount: names.length,
    actualCount: workflows.length,
  });
  if (!completePage(response) || !circleWorkflowsMatch(workflows, names)) {
    trace("workflow-mismatch", { provider: "circleci", run });
    return "failure";
  }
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

function circleWorkflowsMatch(workflows: JsonObject[], names: string[]): boolean {
  const actual = workflows.map((workflow) => string(workflow.name));
  return new Set(actual).size === actual.length && actual.every((name) => names.includes(name));
}

async function circleWorkflowState(
  api: Api,
  workflow: JsonObject | undefined,
  name: string,
): Promise<Verification> {
  if (!workflow || workflow.status == null || active.has(string(workflow.status))) return "pending";
  if (workflow.status !== "success") {
    trace("workflow-terminal-failure", { provider: "circleci", name });
    return "failure";
  }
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
  const pipeline = object(object(await api.semaphore("pipelines/" + run.pipeline)).pipeline);
  const file = weeklyDeadline === undefined ? "external-pr.yml" : "external-release.yml";
  const done = typeof pipeline.state === "string" && pipeline.state.toLowerCase() === "done";
  const passed = typeof pipeline.result === "string" && pipeline.result.toLowerCase() === "passed";
  const match = evidence([
    identity("semaphore", run, "workflow.commit_sha", workflow.commit_sha, expected),
    identity("semaphore", run, "workflow.project_id", workflow.project_id, project),
    identity("semaphore", run, "workflow.initial_ppl_id", workflow.initial_ppl_id, run.pipeline),
    identity("semaphore", run, "pipeline.commit_sha", pipeline.commit_sha, expected),
    identity("semaphore", run, "pipeline.project_id", pipeline.project_id, project),
    identity("semaphore", run, "pipeline.wf_id", pipeline.wf_id, run.workflow),
    identity("semaphore", run, "pipeline.yaml_file_name", pipeline.yaml_file_name, file),
  ]);
  trace("semaphore-pipeline", { run, expected, done, passed, identity: match });
  if (match === "failure") return "failure";
  if (!done) return "pending";
  if (!passed || match !== "success") return "failure";
  if (weeklyDeadline !== undefined && !weeklyCompletionValid(api, pipeline, weeklyDeadline))
    return "failure";
  return semaphoreJobState(api, run.pipeline);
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
  trace("semaphore-job-evidence", { pipeline, blockCount: blocks.length });
  if (blocks.length !== 1 || blocks[0].name !== "Quality") return "failure";
  const jobs = array(blocks[0].jobs).map(object);
  return jobs.length === 1 && jobs[0].name === "quality-checks" && jobs[0].result === "PASSED"
    ? "success"
    : "failure";
}
