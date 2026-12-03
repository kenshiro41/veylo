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
import { cancelCircleV3, circleObject, circleV3State } from "./external-ci-circle-v3.ts";
import type { CircleRun } from "./external-ci-circle-v3.ts";
import {
  check,
  evidence,
  identity,
  missing,
  responseField,
  safeState,
  workflowNames,
} from "./external-ci-evidence.ts";

// Preparation may perform I/O, but the returned operation starts the provider
// POST immediately when invoked. No preparation or await belongs before that POST.
export type PreparedLaunch = () => Promise<ProviderRun>;

export function prepareCircle(api: Api, candidate: Candidate, checks: string[]): PreparedLaunch {
  const browserChecks = checks.filter((key) => key !== "storybook");
  const browser = browserChecks.length > 0;
  const storybook = checks.includes("storybook");
  requireCondition(browser || storybook, "No CircleCI checks");
  const project = uuid(api.circleProject);
  const pipeline = uuid(api.circlePipeline);
  const path = "v3/runs?filter[project_id]=" + project;
  const ref = "pull/" + candidate.number + "/merge";
  const parameters = {
    external_checks: true,
    expected_sha: candidate.merge,
    base_sha: candidate.base,
    head_sha: candidate.head,
    checks: browserChecks.join(","),
    run_browser: browser,
    run_storybook: storybook,
    browser_executor: checks.includes("visual") ? "vm-x64" : "vm-arm-gen2",
    storybook_executor: "vm-arm-gen2",
  };
  const body = {
    data: {
      attributes: { config: { branch: ref }, checkout: { branch: ref }, parameters },
      references: { pipeline: { id: pipeline } },
    },
  };
  return async () => {
    const response = await api.circle(path, body);
    const result = responseField("circleci", "launch", "data", () => object(object(response).data));
    return {
      provider: "circleci",
      id: responseField("circleci", "launch", "id", () => uuid(result.id)),
      mask: browser ? (storybook ? "bs" : "b") : "s",
      version: 3,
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
    const response = await api.semaphore("plumber-workflows", body);
    const result = responseField("semaphore", "launch", "response", () => object(response));
    return {
      provider: "semaphore",
      workflow: responseField("semaphore", "launch", "workflow_id", () => uuid(result.workflow_id)),
      pipeline: responseField("semaphore", "launch", "pipeline_id", () => uuid(result.pipeline_id)),
    };
  };
}

const active = new Set(["running", "on_hold", "not_run", "queued", "failing"]);
const circleTerminal = ["success", "failed", "error", "canceled", "unauthorized"] as const;
const semaphoreStates = [
  "initializing",
  "pending",
  "queuing",
  "running",
  "stopping",
  "done",
] as const;
const semaphoreResults = ["passed", "failed", "stopped", "canceled"] as const;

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
  if (run?.provider === "circleci" && run.version === 3) {
    await cancelCircleV3(api, run);
  } else if (run?.provider === "circleci") {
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
  if (run.version === 3) return circleV3State(api, run, expected);
  const match = await circleLegacyIdentity(api, run, expected);
  if (match === "failure") return "failure";
  const result = await circleLegacyWorkflows(api, run, expected);
  if (result !== "success") return result;
  return check(run, "pipeline.identity", match === "success", {
    expected: "complete",
    observed: match,
  })
    ? "success"
    : "failure";
}

async function circleLegacyIdentity(
  api: Api,
  run: CircleRun,
  expected: string,
): Promise<Verification> {
  // Only existing v2 records use legacy reads/cancellation; never launch via v2.
  const rawPipeline = await api.circle("pipeline/" + run.id);
  const pipeline = responseField("circleci", "reconcile", "pipeline", () => object(rawPipeline));
  if (pipeline.state === "errored") {
    trace("pipeline-errors", { run, errored: true });
    return "failure";
  }
  const errors = responseField("circleci", "reconcile", "pipeline.errors", () =>
    array(pipeline.errors),
  );
  if (errors.length !== 0) {
    trace("pipeline-errors", {
      provider: "circleci",
      run,
      count: errors.length,
      errored: false,
    });
    return "failure";
  }
  const match = evidence([
    identity(
      run,
      "vcs.revision",
      missing(pipeline.vcs)
        ? undefined
        : responseField("circleci", "reconcile", "pipeline.vcs", () => object(pipeline.vcs))
            .revision,
      expected,
    ),
    identity(run, "project_slug", pipeline.project_slug, "gh/" + api.repository),
  ]);
  return match;
}

async function circleLegacyWorkflows(
  api: Api,
  run: CircleRun,
  expected: string,
): Promise<Verification> {
  const response = circleObject(
    "workflows.response",
    await api.circle("pipeline/" + run.id + "/workflow"),
  );
  const workflows = responseField("circleci", "reconcile", "workflows.items", () =>
    array(response.items).map(object),
  );
  const names = workflowNames(run);
  trace("circle-workflows", {
    run,
    expected,
    expectedCount: names.length,
    actualCount: workflows.length,
  });
  const pageValid = check(run, "workflows.pagination", completePage(response), {
    expected: "complete",
  });
  const namesValid = check(run, "workflows.names", circleWorkflowsMatch(workflows, names), {
    expected: names.join(","),
  });
  if (!pageValid || !namesValid) return "failure";
  let pending = false;
  for (const name of names) {
    const result = await circleWorkflowState(
      api,
      run,
      workflows.find((item) => item.name === name),
      name,
    );
    if (result === "failure") return "failure";
    if (result === "pending") pending = true;
  }
  return pending ? "pending" : "success";
}

function circleWorkflowsMatch(workflows: JsonObject[], names: string[]): boolean {
  const actual = workflows.map((workflow) =>
    responseField("circleci", "reconcile", "workflow.name", () => string(workflow.name)),
  );
  return new Set(actual).size === actual.length && actual.every((name) => names.includes(name));
}

async function circleWorkflowState(
  api: Api,
  run: Extract<ProviderRun, { provider: "circleci" }>,
  workflow: JsonObject | undefined,
  name: string,
): Promise<Verification> {
  const status = safeState(workflow?.status, [...active, ...circleTerminal]);
  trace("workflow-state", { run, name, status });
  if (!workflow || status === "missing" || active.has(status)) return "pending";
  if (
    !check(run, "workflow.status", workflow.status === "success", {
      expected: "success",
      observed: status,
    })
  )
    return "failure";
  const id = responseField("circleci", "reconcile", "workflow.id", () => uuid(workflow.id));
  return circleLegacyJobState(api, run, id, name);
}

async function circleLegacyJobState(
  api: Api,
  run: CircleRun,
  id: string,
  name: string,
): Promise<Verification> {
  const response = await api.circle("workflow/" + id + "/job");
  const jobs = responseField("circleci", "reconcile", "jobs.response", () => object(response));
  const items = responseField("circleci", "reconcile", "jobs.items", () =>
    array(jobs.items).map(object),
  );
  const pageValid = check(run, "jobs.pagination", completePage(jobs), { expected: "complete" });
  const countValid = check(run, "jobs.count", items.length === 1, {
    expected: 1,
    observed: items.length,
  });
  const expectedName = name === "external-browser" ? "browser-checks" : "storybook-checks";
  const job = items.at(0);
  const nameValid = check(run, "job.name", job?.name === expectedName, { expected: expectedName });
  const jobStatus = safeState(job?.status, [...active, ...circleTerminal]);
  const statusValid = check(run, "job.status", job?.status === "success", {
    expected: "success",
    observed: jobStatus,
  });
  return pageValid && countValid && nameValid && statusValid ? "success" : "failure";
}

export async function semaphoreState(
  api: Api,
  project: string,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
  { expected, weeklyDeadline }: { expected: string; weeklyDeadline?: number },
): Promise<Verification> {
  const rawWorkflow = await api.semaphore("plumber-workflows/" + run.workflow);
  const workflow = responseField("semaphore", "reconcile", "workflow", () =>
    object(object(rawWorkflow).workflow),
  );
  const rawPipeline = await api.semaphore("pipelines/" + run.pipeline);
  const pipeline = responseField("semaphore", "reconcile", "pipeline", () =>
    object(object(rawPipeline).pipeline),
  );
  const file = weeklyDeadline === undefined ? "external-pr.yml" : "external-release.yml";
  const state = safeState(pipeline.state, semaphoreStates);
  const result = safeState(pipeline.result, semaphoreResults);
  const done = state === "done";
  const match = evidence([
    identity(run, "workflow.wf_id", workflow.wf_id, run.workflow),
    identity(run, "pipeline.ppl_id", pipeline.ppl_id, run.pipeline),
    identity(run, "pipeline.working_directory", pipeline.working_directory, ".semaphore"),
    identity(run, "workflow.commit_sha", workflow.commit_sha, expected),
    identity(run, "workflow.project_id", workflow.project_id, project),
    identity(run, "workflow.initial_ppl_id", workflow.initial_ppl_id, run.pipeline),
    identity(run, "pipeline.commit_sha", pipeline.commit_sha, expected),
    identity(run, "pipeline.project_id", pipeline.project_id, project),
    identity(run, "pipeline.wf_id", pipeline.wf_id, run.workflow),
    identity(run, "pipeline.yaml_file_name", pipeline.yaml_file_name, file),
  ]);
  trace("semaphore-pipeline", { run, expected, state, result, identity: match });
  if (match === "failure") return "failure";
  if (state === "unknown" || state === "invalid-type") {
    check(run, "pipeline.state", false, { expected: semaphoreStates.join(","), observed: state });
    return "pending";
  }
  if (!done) return "pending";
  const passed = check(run, "pipeline.result", result === "passed", {
    expected: "passed",
    observed: result,
  });
  const complete = check(run, "pipeline.identity", match === "success", {
    expected: "complete",
    observed: match,
  });
  if (!passed || !complete) return "failure";
  if (weeklyDeadline !== undefined && !weeklyCompletionValid(api, pipeline, weeklyDeadline))
    return "failure";
  return semaphoreJobState(api, run);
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

async function semaphoreJobState(
  api: Api,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
): Promise<Verification> {
  const response = await api.semaphore("pipelines/" + run.pipeline + "?detailed=true");
  const detail = responseField("semaphore", "reconcile", "detail", () => object(response));
  const blocks = responseField("semaphore", "reconcile", "blocks", () =>
    array(detail.blocks).map(object),
  );
  const countValid = check(run, "blocks.count", blocks.length === 1, {
    expected: 1,
    observed: blocks.length,
  });
  const nameValid = check(run, "block.name", blocks[0]?.name === "Quality", {
    expected: "Quality",
  });
  if (!countValid || !nameValid) return "failure";
  const jobs = responseField("semaphore", "reconcile", "block.jobs", () =>
    array(blocks[0].jobs).map(object),
  );
  const jobCount = check(run, "jobs.count", jobs.length === 1, {
    expected: 1,
    observed: jobs.length,
  });
  const jobName = check(run, "job.name", jobs[0]?.name === "quality-checks", {
    expected: "quality-checks",
  });
  const result = safeState(jobs[0]?.result, semaphoreResults);
  const jobResult = check(run, "job.result", jobs[0]?.result === "PASSED", {
    expected: "PASSED",
    observed: result,
  });
  return jobCount && jobName && jobResult ? "success" : "failure";
}
