import { array, object, requireCondition, string, trace, uuid } from "./external-ci-api.ts";
import type { Api, JsonObject, ProviderRun, Verification } from "./external-ci-api.ts";
import {
  check,
  evidence,
  identity,
  missing,
  responseField,
  safeState,
  workflowNames,
} from "./external-ci-evidence.ts";

export type CircleRun = Extract<ProviderRun, { provider: "circleci" }>;

export function circleObject(field: string, value: unknown): JsonObject {
  return responseField("circleci", "reconcile", field, () => object(value));
}

export function circleResource(value: unknown) {
  const item = circleObject("data.item", value);
  return {
    id: responseField("circleci", "reconcile", "data.id", () => uuid(item.id)),
    attributes: circleObject("data.attributes", item.attributes),
    references: missing(item.references) ? {} : circleObject("data.references", item.references),
  };
}

export function referenceId(references: JsonObject, name: string): unknown {
  return missing(references[name])
    ? undefined
    : circleObject("references." + name, references[name]).id;
}

function eventVcs(references: JsonObject): JsonObject | undefined {
  if (missing(references.event)) return undefined;
  const event = circleObject("references.event", references.event);
  if (missing(event.attributes)) return undefined;
  const attributes = circleObject("event.attributes", event.attributes);
  return missing(attributes.vcs) ? undefined : circleObject("event.attributes.vcs", attributes.vcs);
}

function fullRevision(vcs: JsonObject, repository: string, abbreviated: string): unknown {
  const url = missing(vcs.commit)
    ? undefined
    : circleObject("event.attributes.vcs.commit", vcs.commit).url;
  if (missing(url) || url === "") return abbreviated.length === 40 ? abbreviated : undefined;

  const prefix = "https://github.com/" + repository + "/commit/";
  if (typeof url !== "string" || !url.startsWith(prefix)) return false;
  const full = url.slice(prefix.length);
  return /^[0-9a-f]{40}$/.test(full) && full.startsWith(abbreviated) ? full : false;
}

// CircleCI v3 can return an abbreviated revision and a full GitHub commit URL.
// Resolve only repository-bound full SHA evidence; never accept a prefix alone.
export function revision(references: JsonObject, repository: string, expected: string): unknown {
  const vcs = eventVcs(references);
  if (vcs === undefined) return undefined;
  const abbreviated = vcs.revision;
  if (missing(abbreviated) || abbreviated === "") return undefined;
  if (typeof abbreviated !== "string" || !/^[0-9a-f]{1,40}$/.test(abbreviated)) return false;
  if (!expected.startsWith(abbreviated)) return false;
  return fullRevision(vcs, repository, abbreviated);
}

function valueType(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

function collectionItems(response: JsonObject, collection: "workflows" | "jobs") {
  const page = response.page;
  const pageObject =
    page !== null && typeof page === "object" && !Array.isArray(page) ? object(page) : undefined;
  trace("circle-collection-shape", {
    collection,
    dataType: valueType(response.data),
    dataCount: Array.isArray(response.data) ? response.data.length : undefined,
    pagePresent: Object.hasOwn(response, "page"),
    pageType: valueType(page),
    nextPresent: pageObject !== undefined && Object.hasOwn(pageObject, "next"),
    nextType: valueType(pageObject?.next),
  });
  return responseField("circleci", "reconcile", "collection.data", () => array(response.data)).map(
    circleResource,
  );
}

const workflowPageSize = 20;

function workflowCursor(response: JsonObject, count: number): string | null {
  // The authenticated workflows response for PR #219 omits page entirely.
  // With an explicit limit, only a short page of this observed shape can end
  // the listing. Present but malformed metadata remains a schema error.
  if (!Object.hasOwn(response, "page")) {
    return responseField("circleci", "reconcile", "collection.page", () => {
      requireCondition(count < workflowPageSize, "Missing CircleCI pagination on full page");
      return null;
    });
  }
  const page = circleObject("collection.page", response.page);
  if (page.next === null) return null;
  return responseField("circleci", "reconcile", "page.next", () => {
    const next = string(page.next);
    requireCondition(next.length > 0, "Empty CircleCI cursor");
    return next;
  });
}

async function circlePages(api: Api, path: string) {
  const items: ReturnType<typeof circleResource>[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const response = circleObject(
      "collection",
      await api.circle(
        path +
          "&page[limit]=" +
          workflowPageSize +
          (cursor === null ? "" : "&page[cursor]=" + encodeURIComponent(cursor)),
      ),
    );
    const pageItems = collectionItems(response, "workflows");
    responseField("circleci", "reconcile", "collection.data", () =>
      requireCondition(pageItems.length <= workflowPageSize, "CircleCI page exceeds limit"),
    );
    items.push(...pageItems);
    const next = workflowCursor(response, pageItems.length);
    if (next !== null) {
      responseField("circleci", "reconcile", "page.next", () =>
        requireCondition(!cursors.has(next), "Repeated CircleCI cursor"),
      );
      cursors.add(next);
    }
    cursor = next;
  } while (cursor !== null);
  return items;
}

async function circleJobs(api: Api, workflowId: string) {
  // GET /v3/jobs has no page parameters in the v3 API contract.
  const response = circleObject(
    "collection",
    await api.circle("v3/jobs?filter[workflow_id]=" + workflowId),
  );
  const jobs = collectionItems(response, "jobs");
  if (Object.hasOwn(response, "page")) {
    const page = circleObject("collection.page", response.page);
    responseField("circleci", "reconcile", "page.next", () =>
      requireCondition(page.next === null, "Unexpected CircleCI job pagination"),
    );
  }
  return jobs;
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
    return check(run, field + "." + outcomeField, outcome === "succeeded", {
      expected: "succeeded",
      observed: outcome,
    })
      ? "success"
      : "failure";
  return "pending";
}

async function circleRunEvidence(
  api: Api,
  run: CircleRun,
  expected: string,
): Promise<Verification> {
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
  if (!missing(attributes.errors))
    responseField("circleci", "reconcile", "run.errors", () => array(attributes.errors));
  const references = missing(item.references)
    ? {}
    : circleObject("run.references", item.references);
  const match = evidence([
    identity(run, "run.id", item.id, run.id),
    identity(run, "run.project", referenceId(references, "project"), uuid(api.circleProject)),
    identity(run, "run.pipeline", referenceId(references, "pipeline"), uuid(api.circlePipeline)),
    identity(
      run,
      "run.event.vcs.revision",
      revision(references, api.repository, expected),
      expected,
    ),
  ]);
  if (result === "success" && match !== "success") return "failure";
  return evidence([result, match]);
}

export async function circleV3State(
  api: Api,
  run: CircleRun,
  expected: string,
): Promise<Verification> {
  const result = await circleRunEvidence(api, run, expected);
  if (result === "failure") return result;
  const workflows = await circlePages(api, "v3/workflows?filter[run_id]=" + run.id);
  const names = workflowNames(run);
  if (!validWorkflowNames(run, workflows, names)) return "failure";
  const workflowStates: Verification[] = [];
  for (const workflow of workflows) {
    const state = await circleV3WorkflowState(api, run, workflow);
    if (state === "failure") return state;
    workflowStates.push(state);
  }
  const combined = evidence([
    result,
    ...workflowStates,
    workflows.length === names.length ? "success" : "pending",
  ]);
  if (result === "success" && combined === "pending") {
    trace("terminal-evidence-incomplete", { run });
    return "failure";
  }
  return combined;
}

function validWorkflowNames(
  run: CircleRun,
  workflows: ReturnType<typeof circleResource>[],
  names: string[],
): boolean {
  const actual = workflows.map((workflow) =>
    responseField("circleci", "reconcile", "workflow.name", () => string(workflow.attributes.name)),
  );
  return check(
    run,
    "workflows.names",
    new Set(workflows.map((workflow) => workflow.id)).size === workflows.length &&
      new Set(actual).size === actual.length &&
      actual.every((name) => names.includes(name)),
    { expected: names.join(",") },
  );
}
function workflowState(run: CircleRun, attributes: JsonObject): Verification {
  // Workflows can return outcome (observed in PR #219) or current_outcome
  // (also nullable/optional in the v3 OpenAPI schema). A final outcome must
  // agree with any other populated outcome before it can prove success.
  const outcome = safeState(attributes.outcome, outcomes);
  const current = safeState(attributes.current_outcome, outcomes);
  if (
    safeState(attributes.phase, phases) === "ended" &&
    !missing(attributes.outcome) &&
    !missing(attributes.current_outcome) &&
    !check(run, "workflow.outcomes", outcome === current, {
      expected: outcome,
      observed: current,
    })
  )
    return "failure";
  return v3State(
    run,
    "workflow",
    attributes,
    missing(attributes.outcome) ? "current_outcome" : "outcome",
  );
}

async function circleV3WorkflowState(
  api: Api,
  run: CircleRun,
  workflow: ReturnType<typeof circleResource>,
): Promise<Verification> {
  const workflowMatch = evidence([
    identity(run, "workflow.run", referenceId(workflow.references, "run"), run.id),
    identity(
      run,
      "workflow.project",
      referenceId(workflow.references, "project"),
      uuid(api.circleProject),
    ),
  ]);
  const state = workflowState(run, workflow.attributes);
  const result = evidence([workflowMatch, state]);
  if (result !== "success") return result;
  return circleV3JobState(api, run, workflow);
}

async function circleV3JobState(
  api: Api,
  run: CircleRun,
  workflow: ReturnType<typeof circleResource>,
): Promise<Verification> {
  const jobs = await circleJobs(api, workflow.id);
  const name =
    workflow.attributes.name === "external-browser" ? "browser-checks" : "storybook-checks";
  if (!check(run, "jobs.count", jobs.length === 1, { expected: 1, observed: jobs.length }))
    return "failure";
  const job = jobs[0];
  if (!check(run, "job.name", job.attributes.name === name, { expected: name })) return "failure";
  const jobMatch = evidence([
    identity(run, "job.workflow", referenceId(job.references, "workflow"), workflow.id),
    identity(run, "job.project", referenceId(job.references, "project"), uuid(api.circleProject)),
  ]);
  const jobState = v3State(run, "job", job.attributes, "outcome");
  return evidence([jobMatch, jobState]);
}

export async function cancelCircleV3(api: Api, run: CircleRun): Promise<void> {
  for (const item of await circlePages(api, "v3/workflows?filter[run_id]=" + run.id)) {
    requireCondition(
      referenceId(item.references, "run") === run.id &&
        referenceId(item.references, "project") === uuid(api.circleProject),
      "Workflow identity mismatch",
    );
    if (item.attributes.phase !== "ended")
      await api.circle("v3/workflows/" + item.id + "/cancel", {});
  }
}
