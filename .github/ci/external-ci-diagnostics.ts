import {
  array,
  failureClass,
  object,
  requireCondition,
  string,
  timestamp,
  trace,
  uuid,
} from "./external-ci-api.ts";
import type { Api, Candidate, ProviderRun } from "./external-ci-api.ts";
import { circleObject, circleResource, referenceId, revision } from "./external-ci-circle-v3.ts";
import { responseField } from "./external-ci-evidence.ts";

function matchesRecentRun(
  api: Api,
  item: ReturnType<typeof circleResource>,
  candidate: Candidate,
  since: number,
): boolean {
  return (
    referenceId(item.references, "project") === api.circleProject &&
    referenceId(item.references, "pipeline") === api.circlePipeline &&
    revision(item.references, api.repository, candidate.merge) === candidate.merge &&
    timestamp(item.attributes.created_at) >= since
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
      if (matchesRecentRun(api, item, candidate, since)) ids.push(item.id);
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
  { provider, since }: { provider: ProviderRun["provider"]; since: number },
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
