import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type JsonObject = Record<string, unknown>;

// Only call with locally constructed fields or validated identifiers. Never log
// response bodies, headers, exception messages, or arbitrary provider strings.
export function trace(operation: string, fields: JsonObject): void {
  console.log("[external-ci] " + JSON.stringify({ operation, ...fields }));
}

export class ProviderHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super("Provider HTTP " + status);
    this.status = status;
  }
}

export class ProviderSchemaError extends Error {
  constructor() {
    super("Invalid provider response schema");
  }
}

export function failureClass(error: unknown): string {
  if (error instanceof ProviderSchemaError) return "schema-mismatch";
  if (error instanceof ProviderHttpError) {
    if (error.status === 401 || error.status === 403) return "authorization";
    if (error.status === 400 || error.status === 404 || error.status === 422)
      return "request-rejected";
    return "http-error";
  }
  if (error instanceof SyntaxError) return "invalid-json";
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))
    return "timeout";
  if (error instanceof TypeError) return "transport";
  return "operation-error";
}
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
  | { provider: "circleci"; id: string; mask: "b" | "s" | "bs"; version?: 3 }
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

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  requireCondition(isObject(value), "Invalid API object");
  return value;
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

export function uuid(value: unknown): string {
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
  const parts = description.split(":");
  if (parts.length !== 3) return undefined;
  const [kind, id, detail] = parts;
  try {
    if (
      (kind === "circle" || kind === "circle3") &&
      (detail === "b" || detail === "s" || detail === "bs")
    )
      return {
        provider: "circleci",
        id: uuid(id),
        mask: detail,
        ...(kind === "circle3" ? { version: 3 as const } : {}),
      };
    if (kind === "semaphore")
      return { provider: "semaphore", workflow: uuid(id), pipeline: uuid(detail) };
  } catch {
    return undefined;
  }
  return undefined;
}

export function encodeRun(run: ProviderRun): string {
  return run.provider === "circleci"
    ? (run.version === 3 ? "circle3:" : "circle:") + run.id + ":" + run.mask
    : "semaphore:" + run.workflow + ":" + run.pipeline;
}

export type Api = {
  repository: string;
  now: () => number;
  github: (path: string, body?: JsonObject) => Promise<unknown>;
  pages: (path: string) => Promise<unknown[]>;
  circleProject?: string;
  circlePipeline?: string;
  circle: (path: string, body?: JsonObject, signal?: AbortSignal) => Promise<unknown>;
  semaphore: (path: string, body?: JsonObject, signal?: AbortSignal) => Promise<unknown>;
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

function selectCandidate(
  candidate: Candidate,
  { git, env, root }: { git: Api["git"]; env: NodeJS.ProcessEnv; root: string },
): Set<string> {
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
}

export async function request(
  url: string,
  headers: Record<string, string>,
  body?: JsonObject,
  signal?: AbortSignal,
): Promise<unknown> {
  // Never follow a redirect or retry a non-idempotent provider POST.
  const method = body === undefined ? "GET" : "POST";
  const endpoint = new URL(url);
  const fields = {
    provider: endpoint.hostname === "circleci.com" ? "circleci" : "semaphore",
    method,
    path: endpoint.pathname,
  };
  const started = Date.now();
  trace("api-request", fields);
  try {
    const response = await fetch(url, {
      method,
      headers: { ...headers, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(30000)])
        : AbortSignal.timeout(30000),
    });
    trace("api-response", {
      ...fields,
      httpStatus: response.status,
      elapsedMs: Date.now() - started,
    });
    if (!response.ok) throw new ProviderHttpError(response.status);
    return json(await response.text());
  } catch (error) {
    trace("api-error", {
      ...fields,
      classification: failureClass(error),
      elapsedMs: Date.now() - started,
    });
    throw error;
  }
}

export function createApi(env: NodeJS.ProcessEnv, root: string): Api {
  const repository = string(env.GITHUB_REPOSITORY);
  requireCondition(/^[\w.-]+\/[\w.-]+$/.test(repository), "Invalid repository");
  const git = (args: string[]) => command("git", args, { cwd: root }).trim();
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
    circleProject: env.EXTERNAL_CIRCLE_PROJECT,
    circlePipeline: env.EXTERNAL_CIRCLE_PIPELINE,
    circle: (path, body, signal) => {
      const v3 = path.startsWith("v3/");
      return request(
        "https://circleci.com/api/" + (v3 ? path : "v2/" + path),
        v3
          ? { Authorization: "Bearer " + string(env.EXTERNAL_CIRCLE_TOKEN) }
          : { "Circle-Token": string(env.EXTERNAL_CIRCLE_TOKEN) },
        body,
        signal,
      );
    },
    semaphore: (path, body, signal) => {
      const org = string(env.EXTERNAL_SEMAPHORE_ORG);
      requireCondition(/^[a-z0-9][a-z0-9-]*$/.test(org), "Invalid Semaphore organization");
      return request(
        "https://" + org + ".semaphoreci.com/api/v1alpha/" + path,
        {
          Authorization: "Token " + string(env.EXTERNAL_SEMAPHORE_TOKEN),
          "User-Agent": "SemaphoreCI v2.0 Client",
        },
        body,
        signal,
      );
    },
    git,
    select: (candidate) => selectCandidate(candidate, { git, env, root }),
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
  {
    state,
    description,
    targetUrl = api.targetUrl,
  }: {
    state: State;
    description: string;
    targetUrl?: string;
  },
): Promise<void> {
  trace("publish-status", { candidateSha: sha(candidateSha), context: name, state, description });
  await api.github("statuses/" + sha(candidateSha), {
    context: name,
    state,
    description,
    target_url: targetUrl,
  });
}
