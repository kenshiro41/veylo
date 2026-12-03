import {
  array,
  decodeRun,
  failureClass,
  object,
  ProviderSchemaError,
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

// Decode only trusted schema fields; never include raw values in diagnostics.
function responseField<T>(
  provider: ProviderRun["provider"],
  operation: string,
  field: string,
  decode: () => T,
): T {
  try {
    return decode();
  } catch {
    trace("response-schema", { provider, operation, field, classification: "schema-mismatch" });
    throw new ProviderSchemaError();
  }
}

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

function safeState(value: unknown, allowed: readonly string[]): string {
  if (value === undefined || value === null || value === "") return "missing";
  if (typeof value !== "string") return "invalid-type";
  return allowed.includes(value.toLowerCase()) ? value.toLowerCase() : "unknown";
}

function check(
  run: ProviderRun,
  field: string,
  valid: boolean,
  expected: string | number,
  observed?: string | number,
): boolean {
  if (!valid)
    trace("evidence-mismatch", {
      run,
      field,
      expected,
      observed,
      classification: "evidence-mismatch",
    });
  return valid;
}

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
type CircleRun = Extract<ProviderRun, { provider: "circleci" }>;

function circleObject(field: string, value: unknown): JsonObject {
  return responseField("circleci", "reconcile", field, () => object(value));
}

function circleResource(value: unknown) {
  const item = circleObject("data.item", value);
  return {
    id: responseField("circleci", "reconcile", "data.id", () => uuid(item.id)),
    attributes: circleObject("data.attributes", item.attributes),
    references: item.references == null ? {} : circleObject("data.references", item.references),
  };
}

function referenceId(references: JsonObject, name: string): unknown {
  return references[name] == null
    ? undefined
    : circleObject("references." + name, references[name]).id;
}

function revision(references: JsonObject): unknown {
  if (references.event == null) return undefined;
  const event = circleObject("references.event", references.event);
  if (event.attributes == null) return undefined;
  const attributes = circleObject("event.attributes", event.attributes);
  return attributes.vcs == null
    ? undefined
    : circleObject("event.attributes.vcs", attributes.vcs).revision;
}

async function circlePages(api: Api, path: string) {
  const items: ReturnType<typeof circleResource>[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const response = circleObject(
      "collection",
      await api.circle(
        path + (cursor === null ? "" : "&page[cursor]=" + encodeURIComponent(cursor)),
      ),
    );
    items.push(
      ...responseField("circleci", "reconcile", "collection.data", () => array(response.data)).map(
        circleResource,
      ),
    );
    const page = circleObject("collection.page", response.page);
    cursor =
      page.next === null
        ? null
        : responseField("circleci", "reconcile", "page.next", () => string(page.next));
    if (cursor !== null) {
      requireCondition(cursor.length > 0 && !cursors.has(cursor), "Invalid CircleCI pagination");
      cursors.add(cursor);
    }
  } while (cursor !== null);
  return items;
}

const phases = ["queued", "held", "started", "ended"];
const outcomes = ["succeeded", "failed", "canceled", "errored", "not_run", "unauthorized"];

function v3State(
  run: CircleRun,
  field: string,
  attributes: JsonObject,
  outcomeField: string,
): Verification {
  const phase = safeState(attributes.phase, phases);
  const outcome = safeState(attributes[outcomeField], outcomes);
  trace("circle-v3-state", { run, field, phase, outcome });
  if (phase === "ended")
    return check(run, field + "." + outcomeField, outcome === "succeeded", "succeeded", outcome)
      ? "success"
      : "failure";
  return "pending";
}

async function circleV3State(api: Api, run: CircleRun, expected: string): Promise<Verification> {
  const item = circleObject(
    "run.data",
    circleObject("run.response", await api.circle("v3/runs/" + run.id)).data,
  );
  const attributes = circleObject("run.attributes", item.attributes);
  if (Array.isArray(attributes.errors) && attributes.errors.length > 0) {
    trace("pipeline-errors", { run, count: attributes.errors.length });
    return "failure";
  }
  const result = v3State(run, "run", attributes, "current_outcome");
  if (result === "failure") return "failure";
  if (attributes.errors != null)
    responseField("circleci", "reconcile", "run.errors", () => array(attributes.errors));
  const references = item.references == null ? {} : circleObject("run.references", item.references);
  const match = evidence([
    identity("circleci", run, "run.id", item.id, run.id),
    identity(
      "circleci",
      run,
      "run.project",
      referenceId(references, "project"),
      uuid(api.circleProject),
    ),
    identity(
      "circleci",
      run,
      "run.pipeline",
      referenceId(references, "pipeline"),
      uuid(api.circlePipeline),
    ),
    identity("circleci", run, "run.event.vcs.revision", revision(references), expected),
  ]);
  if (match === "failure" || (result === "success" && match !== "success")) return "failure";
  const workflows = await circlePages(api, "v3/workflows?filter[run_id]=" + run.id);
  const names = [
    ...(run.mask.includes("b") ? ["external-browser"] : []),
    ...(run.mask.includes("s") ? ["external-storybook"] : []),
  ];
  const actual = workflows.map((workflow) =>
    responseField("circleci", "reconcile", "workflow.name", () => string(workflow.attributes.name)),
  );
  if (
    !check(
      run,
      "workflows.names",
      new Set(actual).size === actual.length && actual.every((name) => names.includes(name)),
      names.join(","),
    )
  )
    return "failure";
  let pending = result === "pending" || match === "pending" || workflows.length !== names.length;
  for (const workflow of workflows) {
    const workflowMatch = evidence([
      identity("circleci", run, "workflow.run", referenceId(workflow.references, "run"), run.id),
      identity(
        "circleci",
        run,
        "workflow.project",
        referenceId(workflow.references, "project"),
        uuid(api.circleProject),
      ),
    ]);
    const state = v3State(run, "workflow", workflow.attributes, "current_outcome");
    if (workflowMatch === "failure" || state === "failure") return "failure";
    if (state === "pending" || workflowMatch === "pending") {
      pending = true;
      continue;
    }
    const jobs = await circlePages(api, "v3/jobs?filter[workflow_id]=" + workflow.id);
    const name =
      workflow.attributes.name === "external-browser" ? "browser-checks" : "storybook-checks";
    if (!check(run, "jobs.count", jobs.length === 1, 1, jobs.length)) return "failure";
    const job = jobs[0];
    if (!check(run, "job.name", job.attributes.name === name, name)) return "failure";
    const jobMatch = evidence([
      identity(
        "circleci",
        run,
        "job.workflow",
        referenceId(job.references, "workflow"),
        workflow.id,
      ),
      identity(
        "circleci",
        run,
        "job.project",
        referenceId(job.references, "project"),
        uuid(api.circleProject),
      ),
    ]);
    const jobState = v3State(run, "job", job.attributes, "outcome");
    if (jobMatch === "failure" || jobState === "failure") return "failure";
    if (jobMatch === "pending" || jobState === "pending") pending = true;
  }
  if (result === "success" && pending) {
    trace("terminal-evidence-incomplete", { run });
    return "failure";
  }
  return pending ? "pending" : "success";
}

function completePage(response: JsonObject): boolean {
  return (
    response.next_page_token === null ||
    response.next_page_token === undefined ||
    response.next_page_token === ""
  );
}

// Diagnostic reads must not consume the budget of another provider. The
// shared abort signal covers the response body as well as the request.
const diagnosticMaxPages = 2;
const diagnosticTimeoutMs = 8000;
const diagnosticPageSize = 20;

async function recentCircleRuns(
  api: Api,
  candidate: Candidate,
  since: number,
  signal: AbortSignal,
) {
  const ids: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;
  let stop = "page-budget";
  const path =
    "v3/runs?filter[project_id]=" + uuid(api.circleProject) + "&page[limit]=" + diagnosticPageSize;
  while (pages < diagnosticMaxPages) {
    signal.throwIfAborted();
    const raw = await api.circle(
      path + (cursor === null ? "" : "&page[cursor]=" + encodeURIComponent(cursor)),
      undefined,
      signal,
    );
    pages++;
    const response = circleObject("collection", raw);
    const items = responseField("circleci", "diagnostic", "collection.data", () =>
      array(response.data),
    );
    requireCondition(items.length <= diagnosticPageSize, "Diagnostic page exceeded limit");
    for (const rawItem of items) {
      const item = circleResource(rawItem);
      if (
        referenceId(item.references, "project") === api.circleProject &&
        referenceId(item.references, "pipeline") === api.circlePipeline &&
        revision(item.references) === candidate.merge &&
        timestamp(item.attributes.created_at) >= since
      )
        ids.push(item.id);
    }
    const page = circleObject("collection.page", response.page);
    cursor =
      page.next === null
        ? null
        : responseField("circleci", "diagnostic", "page.next", () => string(page.next));
    if (cursor === null) {
      stop = "end-of-collection";
      break;
    }
    if (cursor.length === 0 || seen.has(cursor)) {
      stop = "invalid-cursor";
      break;
    }
    seen.add(cursor);
  }
  return { ids, pages, stop, complete: stop === "end-of-collection" };
}

// A listing is diagnostic only: even a unique match does not prove that it
// belongs to this dispatch attempt/profile. Absence is not proof of no launch.
export async function inspectUnknownDispatch(
  api: Api,
  project: string,
  candidate: Candidate,
  provider: ProviderRun["provider"],
  since: number,
): Promise<void> {
  const signal = AbortSignal.timeout(diagnosticTimeoutMs);
  try {
    if (provider === "circleci") {
      const result = await recentCircleRuns(api, candidate, since, signal);
      trace("unknown-dispatch-lookup", { provider, candidateSha: candidate.merge, ...result });
    } else {
      const response = array(
        await api.semaphore(
          "plumber-workflows?project_id=" + uuid(project) + "&created_after=" + since,
          undefined,
          signal,
        ),
      );
      const matches = response
        .map(object)
        .filter((item) => item.project_id === project && item.commit_sha === candidate.merge);
      trace("unknown-dispatch-lookup", {
        provider,
        candidateSha: candidate.merge,
        runs: matches.map((item) => ({
          workflow: uuid(item.wf_id),
          pipeline: uuid(item.initial_ppl_id),
        })),
      });
    }
  } catch (error) {
    trace("unknown-dispatch-lookup-unavailable", {
      provider,
      candidateSha: candidate.merge,
      classification: failureClass(error),
      complete: false,
    });
  }
}

export async function cancel(api: Api, status: Status): Promise<void> {
  if (status.state !== "pending") return;
  const run = decodeRun(status.description);
  if (run?.provider === "circleci" && run.version === 3) {
    for (const item of await circlePages(api, "v3/workflows?filter[run_id]=" + run.id)) {
      requireCondition(
        referenceId(item.references, "run") === run.id &&
          referenceId(item.references, "project") === uuid(api.circleProject),
        "Workflow identity mismatch",
      );
      if (item.attributes.phase !== "ended")
        await api.circle("v3/workflows/" + item.id + "/cancel", {});
    }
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
      "circleci",
      run,
      "vcs.revision",
      pipeline.vcs == null
        ? undefined
        : responseField("circleci", "reconcile", "pipeline.vcs", () => object(pipeline.vcs))
            .revision,
      expected,
    ),
    identity("circleci", run, "project_slug", pipeline.project_slug, "gh/" + api.repository),
  ]);
  if (match === "failure") return "failure";
  const response = circleObject(
    "workflows.response",
    await api.circle("pipeline/" + run.id + "/workflow"),
  );
  const workflows = responseField("circleci", "reconcile", "workflows.items", () =>
    array(response.items).map(object),
  );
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
  const pageValid = check(run, "workflows.pagination", completePage(response), "complete");
  const namesValid = check(
    run,
    "workflows.names",
    circleWorkflowsMatch(workflows, names),
    names.join(","),
  );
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
  if (pending) return "pending";
  return check(run, "pipeline.identity", match === "success", "complete", match)
    ? "success"
    : "failure";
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
  if (!check(run, "workflow.status", workflow.status === "success", "success", status))
    return "failure";
  const id = responseField("circleci", "reconcile", "workflow.id", () => uuid(workflow.id));
  const response = await api.circle("workflow/" + id + "/job");
  const jobs = responseField("circleci", "reconcile", "jobs.response", () => object(response));
  const items = responseField("circleci", "reconcile", "jobs.items", () =>
    array(jobs.items).map(object),
  );
  const pageValid = check(run, "jobs.pagination", completePage(jobs), "complete");
  const countValid = check(run, "jobs.count", items.length === 1, 1, items.length);
  const expectedName = name === "external-browser" ? "browser-checks" : "storybook-checks";
  const job = items[0];
  const nameValid = check(run, "job.name", job?.name === expectedName, expectedName);
  const jobStatus = safeState(job?.status, [...active, ...circleTerminal]);
  const statusValid = check(run, "job.status", job?.status === "success", "success", jobStatus);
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
    identity("semaphore", run, "workflow.wf_id", workflow.wf_id, run.workflow),
    identity("semaphore", run, "pipeline.ppl_id", pipeline.ppl_id, run.pipeline),
    identity(
      "semaphore",
      run,
      "pipeline.working_directory",
      pipeline.working_directory,
      ".semaphore",
    ),
    identity("semaphore", run, "workflow.commit_sha", workflow.commit_sha, expected),
    identity("semaphore", run, "workflow.project_id", workflow.project_id, project),
    identity("semaphore", run, "workflow.initial_ppl_id", workflow.initial_ppl_id, run.pipeline),
    identity("semaphore", run, "pipeline.commit_sha", pipeline.commit_sha, expected),
    identity("semaphore", run, "pipeline.project_id", pipeline.project_id, project),
    identity("semaphore", run, "pipeline.wf_id", pipeline.wf_id, run.workflow),
    identity("semaphore", run, "pipeline.yaml_file_name", pipeline.yaml_file_name, file),
  ]);
  trace("semaphore-pipeline", { run, expected, state, result, identity: match });
  if (match === "failure") return "failure";
  if (state === "unknown" || state === "invalid-type") {
    check(run, "pipeline.state", false, semaphoreStates.join(","), state);
    return "pending";
  }
  if (!done) return "pending";
  const passed = check(run, "pipeline.result", result === "passed", "passed", result);
  const complete = check(run, "pipeline.identity", match === "success", "complete", match);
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
  const countValid = check(run, "blocks.count", blocks.length === 1, 1, blocks.length);
  const nameValid = check(run, "block.name", blocks[0]?.name === "Quality", "Quality");
  if (!countValid || !nameValid) return "failure";
  const jobs = responseField("semaphore", "reconcile", "block.jobs", () =>
    array(blocks[0].jobs).map(object),
  );
  const jobCount = check(run, "jobs.count", jobs.length === 1, 1, jobs.length);
  const jobName = check(run, "job.name", jobs[0]?.name === "quality-checks", "quality-checks");
  const result = safeState(jobs[0]?.result, semaphoreResults);
  const jobResult = check(run, "job.result", jobs[0]?.result === "PASSED", "PASSED", result);
  return jobCount && jobName && jobResult ? "success" : "failure";
}
