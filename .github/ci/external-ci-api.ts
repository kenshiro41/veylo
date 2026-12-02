import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type JsonObject = Record<string, unknown>;
export type State = "pending" | "success" | "failure" | "error";
export type Provider = "circleci" | "semaphore";
export type Profile = "external" | "release";
export type Candidate = {
  number: number;
  head: string;
  base: string;
  merge: string;
  trusted: boolean;
  release: boolean;
};
export type Status = {
  id: number;
  state: State;
  description: string;
  createdAt: number;
  targetUrl: string;
};
export type ProviderRun =
  | { provider: "circleci"; id: string; mask: "b" | "s" | "bs" }
  | { provider: "semaphore"; workflow: string; pipeline: string };
export type Verification = "pending" | "success" | "failure";

export const keys = {
  circleci: ["e2e", "a11y", "visual", "storybook", "pwa", "preview"],
  semaphore: ["coverage", "mutation", "perf", "code_analysis"],
} as const;

export const providers = ["circleci", "semaphore"] as const;
export const profiles = ["external", "release"] as const;
export const timeout = 7200;
export const weeklyContext = "veylo/weekly-semaphore";
export const context = (profile: Profile, provider: Provider) =>
  "veylo/candidate-v1-" + profile + "-" + provider;

export function requireCondition(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export function object(value: unknown): JsonObject {
  requireCondition(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Invalid API object",
  );
  return value as JsonObject;
}

export function array(value: unknown): unknown[] {
  requireCondition(Array.isArray(value), "Invalid API array");
  return value;
}

export function string(value: unknown): string {
  requireCondition(typeof value === "string", "Invalid API string");
  return value;
}

export function integer(value: unknown): number {
  requireCondition(
    typeof value === "number" && Number.isSafeInteger(value) && value > 0,
    "Invalid API ID",
  );
  return value;
}

export function sha(value: unknown): string {
  const result = string(value);
  requireCondition(/^[0-9a-f]{40}$/.test(result), "Invalid candidate SHA");
  return result;
}

function uuid(value: unknown): string {
  const result = string(value);
  requireCondition(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result),
    "Invalid provider ID",
  );
  return result;
}

export function timestamp(value: unknown): number {
  const input = string(value);
  requireCondition(
    /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(input),
    "Invalid timestamp",
  );
  const time = Math.floor(Date.parse(input) / 1000);
  requireCondition(Number.isSafeInteger(time) && time > 0, "Invalid timestamp");
  return time;
}

export function decodeRun(description: string): ProviderRun | undefined {
  const [kind, id, detail, extra] = description.split(":");
  if (extra !== undefined) return undefined;
  try {
    if (kind === "circle" && (detail === "b" || detail === "s" || detail === "bs"))
      return { provider: "circleci", id: uuid(id), mask: detail };
    if (kind === "semaphore")
      return { provider: "semaphore", workflow: uuid(id), pipeline: uuid(detail) };
  } catch {
    return undefined;
  }
  return undefined;
}

export function encodeRun(run: ProviderRun): string {
  return run.provider === "circleci"
    ? "circle:" + run.id + ":" + run.mask
    : "semaphore:" + run.workflow + ":" + run.pipeline;
}

export type Api = {
  repository: string;
  now: () => number;
  github: (path: string, body?: JsonObject) => Promise<unknown>;
  pages: (path: string) => Promise<unknown[]>;
  circle: (path: string, body?: JsonObject) => Promise<unknown>;
  semaphore: (path: string, body?: JsonObject) => Promise<unknown>;
  git: (args: string[]) => string;
  select: (candidate: Candidate) => Set<string>;
  targetUrl: string;
};

function command(
  file: string,
  args: string[],
  options: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  try {
    return execFileSync(file, args, {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      timeout: 120000,
      stdio: ["pipe", "pipe", "pipe"],
      ...options,
    });
  } catch {
    // API payloads and command stderr may contain credentials.
    throw new Error(file + " command failed");
  }
}

function json(output: string): unknown {
  return output.trim() ? JSON.parse(output) : null;
}

export function createApi(env: NodeJS.ProcessEnv, root: string): Api {
  const repository = string(env.GITHUB_REPOSITORY);
  requireCondition(/^[\w.-]+\/[\w.-]+$/.test(repository), "Invalid repository");
  const git = (args: string[]) => command("git", args, { cwd: root }).trim();
  async function request(
    url: string,
    headers: Record<string, string>,
    body?: JsonObject,
  ): Promise<unknown> {
    // Never follow a redirect or retry a non-idempotent provider POST.
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    requireCondition(response.ok, "Provider HTTP " + response.status);
    return json(await response.text());
  }
  return {
    repository,
    now: () => Math.floor(Date.now() / 1000),
    targetUrl:
      string(env.GITHUB_SERVER_URL) +
      "/" +
      repository +
      "/actions/runs/" +
      string(env.GITHUB_RUN_ID),
    github: async (path, body) =>
      json(
        command(
          "gh",
          [
            "api",
            "repos/" + repository + "/" + path,
            ...(body === undefined ? [] : ["--method", "POST", "--input", "-"]),
          ],
          { input: body === undefined ? undefined : JSON.stringify(body), env },
        ),
      ),
    pages: async (path) =>
      array(
        json(
          command("gh", ["api", "--paginate", "--slurp", "repos/" + repository + "/" + path], {
            env,
          }),
        ),
      ),
    circle: (path, body) =>
      request(
        "https://circleci.com/api/v2/" + path,
        { "Circle-Token": string(env.EXTERNAL_CIRCLE_TOKEN) },
        body,
      ),
    semaphore: (path, body) => {
      const org = string(env.EXTERNAL_SEMAPHORE_ORG);
      requireCondition(/^[a-z0-9][a-z0-9-]*$/.test(org), "Invalid Semaphore organization");
      return request(
        "https://" + org + ".semaphoreci.com/api/v1alpha/" + path,
        { Authorization: "Token " + string(env.EXTERNAL_SEMAPHORE_TOKEN) },
        body,
      );
    },
    git,
    select: (candidate) => {
      const ref = "refs/veylo/external/" + candidate.number;
      git(["fetch", "--no-tags", "origin", "+refs/pull/" + candidate.number + "/merge:" + ref]);
      requireCondition(
        git(["rev-parse", ref]) === candidate.merge &&
          git(["rev-parse", candidate.merge + "^1"]) === candidate.base &&
          git(["rev-parse", candidate.merge + "^2"]) === candidate.head,
        "Candidate parents changed",
      );
      const directory = mkdtempSync(join(tmpdir(), "veylo-ci-"));
      let added = false;
      try {
        git([
          "-c",
          "core.hooksPath=/dev/null",
          "worktree",
          "add",
          "--no-checkout",
          "--detach",
          directory,
          candidate.merge,
        ]);
        added = true;
        const output = command(
          "bash",
          [join(root, ".github/ci/check-paths.sh"), candidate.base, candidate.head],
          { cwd: directory, env: { ...env, GITHUB_RUN_ATTEMPT: "1" } },
        );
        const lines = output.trim().split("\n");
        const selected = new Set<string>();
        for (const key of [...keys.circleci, ...keys.semaphore]) {
          const values = lines.filter((line) => line.startsWith(key + "="));
          requireCondition(
            values.length === 1 && (values[0] === key + "=true" || values[0] === key + "=false"),
            "Invalid check selection",
          );
          if (values[0] === key + "=true") selected.add(key);
        }
        return selected;
      } finally {
        if (added) git(["worktree", "remove", "--force", directory]);
        else rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

export async function latest(
  api: Api,
  candidateSha: string,
  name: string,
): Promise<Status | undefined> {
  const pages = await api.pages("commits/" + sha(candidateSha) + "/statuses?per_page=100");
  for (const item of pages.flatMap(array)) {
    const entry = object(item);
    if (entry.context !== name || object(entry.creator).login !== "github-actions[bot]") continue;
    const state = entry.state;
    requireCondition(
      state === "pending" || state === "success" || state === "failure" || state === "error",
      "Invalid status state",
    );
    return {
      id: integer(entry.id),
      state,
      description: string(entry.description),
      createdAt: timestamp(entry.created_at),
      targetUrl: string(entry.target_url ?? ""),
    };
  }
  return undefined;
}

export async function publish(
  api: Api,
  candidateSha: string,
  name: string,
  state: State,
  description: string,
  targetUrl = api.targetUrl,
): Promise<void> {
  await api.github("statuses/" + sha(candidateSha), {
    context: name,
    state,
    description,
    target_url: targetUrl,
  });
}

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
  candidateSha: string,
  checks: string[],
  candidate?: Candidate,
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
  return response.next_page_token == null || response.next_page_token === "";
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
  if (
    object(pipeline.vcs).revision !== expected ||
    pipeline.project_slug !== "gh/" + api.repository ||
    array(pipeline.errors).length
  )
    return "failure";
  const response = object(await api.circle("pipeline/" + run.id + "/workflow"));
  const workflows = array(response.items).map(object);
  const names = [
    ...(run.mask.includes("b") ? ["external-browser"] : []),
    ...(run.mask.includes("s") ? ["external-storybook"] : []),
  ];
  const actual = workflows.map((workflow) => string(workflow.name));
  if (
    !completePage(response) ||
    new Set(actual).size !== actual.length ||
    actual.some((name) => !names.includes(name))
  )
    return "failure";
  let pending = false;
  for (const name of names) {
    const workflow = workflows.find((item) => item.name === name);
    if (!workflow || active.has(string(workflow.status))) {
      pending = true;
      continue;
    }
    if (workflow.status !== "success") return "failure";
    const jobs = object(await api.circle("workflow/" + uuid(workflow.id) + "/job"));
    const items = array(jobs.items).map(object);
    if (
      !completePage(jobs) ||
      items.length !== 1 ||
      items[0].name !== (name === "external-browser" ? "browser-checks" : "storybook-checks") ||
      items[0].status !== "success"
    )
      return "failure";
  }
  return pending ? "pending" : "success";
}

export async function semaphoreState(
  api: Api,
  project: string,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
  expected: string,
  weeklyDeadline?: number,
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
  if (
    pipeline.commit_sha !== expected ||
    pipeline.project_id !== project ||
    pipeline.wf_id !== run.workflow ||
    pipeline.yaml_file_name !== file
  )
    return "failure";
  if (string(pipeline.state).toLowerCase() !== "done") return "pending";
  if (string(pipeline.result).toLowerCase() !== "passed") return "failure";
  if (weeklyDeadline !== undefined) {
    try {
      const created = timestamp(pipeline.created_at);
      const done = timestamp(pipeline.done_at);
      if (
        pipeline.branch_name !== "main" ||
        done < created ||
        done > api.now() ||
        done > weeklyDeadline
      )
        return "failure";
    } catch {
      return "failure";
    }
  }
  const detail = object(await api.semaphore("pipelines/" + run.pipeline + "?detailed=true"));
  const blocks = array(detail.blocks).map(object);
  if (blocks.length !== 1 || blocks[0].name !== "Quality") return "failure";
  const jobs = array(blocks[0].jobs).map(object);
  return jobs.length === 1 && jobs[0].name === "quality-checks" && jobs[0].result === "PASSED"
    ? "success"
    : "failure";
}
