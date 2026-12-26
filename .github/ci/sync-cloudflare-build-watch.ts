import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type WatchPaths = { path_includes: string[]; path_excludes: string[] };
export type ApiRequest = (url: string, init: RequestInit) => Promise<Response>;
type Target = {
  accountId: string;
  workerTag: string;
  repositoryId: string;
  token: string;
};

class SyncError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isPathList(value: unknown): value is string[] {
  return (
    isUnknownArray(value) &&
    value.every((path) => typeof path === "string" && path.length > 0 && path === path.trim()) &&
    new Set(value).size === value.length
  );
}

export function parseWatchPaths(value: unknown): WatchPaths {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    !isPathList(value.path_includes) ||
    value.path_includes.length === 0 ||
    !isPathList(value.path_excludes)
  ) {
    throw new SyncError("Invalid build watch paths configuration");
  }
  return { path_includes: value.path_includes, path_excludes: value.path_excludes };
}

function validateTarget(target: Target) {
  if (
    !/^[a-f0-9]{32}$/iu.test(target.accountId) ||
    !/^[a-f0-9]{32}$/iu.test(target.workerTag) ||
    !/^\d+$/u.test(target.repositoryId) ||
    !target.token.trim()
  ) {
    throw new SyncError(
      "Missing or invalid Cloudflare Builds credentials/variables; no sync performed",
    );
  }
}

function samePaths(actual: unknown, expected: string[]) {
  return (
    isPathList(actual) &&
    actual.length === expected.length &&
    expected.every((path) => actual.includes(path))
  );
}

function matchesPaths(settings: Record<string, unknown>, paths: WatchPaths) {
  return (
    samePaths(settings.path_includes, paths.path_includes) &&
    samePaths(settings.path_excludes, paths.path_excludes)
  );
}

function matchesRepository(connection: unknown, repositoryId: string) {
  return (
    isRecord(connection) &&
    connection.branch === "main" &&
    connection.provider_type === "github" &&
    connection.provider_account_name === "kenshiro41" &&
    connection.repo_name === "veylo" &&
    connection.repo_id === repositoryId
  );
}

function productionSettings(result: unknown, target: Target) {
  if (
    !isRecord(result) ||
    result.script_tag !== target.workerTag ||
    !matchesRepository(result.git_repository, target.repositoryId)
  ) {
    throw new SyncError("Configured Worker is not the expected production repository/main");
  }
  const settings = result.production_settings;
  if (
    !isRecord(settings) ||
    !isPathList(settings.path_includes) ||
    !isPathList(settings.path_excludes)
  ) {
    throw new SyncError("Invalid production watch paths response");
  }
  return settings;
}

function cloudflareApi(target: Target, request: ApiRequest) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/builds/workers/${target.workerTag}`;
  return async (paths?: WatchPaths): Promise<unknown> => {
    const method = paths ? "PATCH" : "GET";
    let response: Response;
    try {
      response = await request(url, {
        method,
        headers: {
          Authorization: `Bearer ${target.token}`,
          "Content-Type": "application/json",
        },
        body: paths ? JSON.stringify({ production_settings: paths }) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new SyncError(`Cloudflare ${method} request failed`);
    }
    if (!response.ok) throw new SyncError(`Cloudflare ${method} HTTP ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SyncError(`Cloudflare ${method} returned invalid JSON`);
    }
    if (!isRecord(body) || body.success !== true || !("result" in body)) {
      throw new SyncError(`Cloudflare ${method} API response unsuccessful`);
    }
    return body.result;
  };
}

export async function syncWatchPaths(
  value: unknown,
  target: Target,
  request: ApiRequest = fetch,
): Promise<"unchanged" | "updated"> {
  const paths = parseWatchPaths(value);
  validateTarget(target);
  const api = cloudflareApi(target, request);
  const before = productionSettings(await api(), target);
  if (matchesPaths(before, paths)) return "unchanged";
  productionSettings(await api(paths), target);
  const after = productionSettings(await api(), target);
  if (!matchesPaths(after, paths)) {
    throw new SyncError("Cloudflare watch paths verification failed");
  }
  return "updated";
}

async function main() {
  if (
    process.env.GITHUB_REF !== "refs/heads/main" ||
    process.env.GITHUB_REPOSITORY !== "kenshiro41/veylo"
  ) {
    throw new SyncError("Cloudflare Builds sync requires the production repository/main");
  }
  const config: unknown = JSON.parse(
    readFileSync(new URL("../cloudflare-build-watch.json", import.meta.url), "utf8"),
  );
  const status = await syncWatchPaths(config, {
    accountId: process.env.CLOUDFLARE_BUILDS_ACCOUNT_ID ?? "",
    workerTag: process.env.CLOUDFLARE_BUILDS_WORKER_TAG ?? "",
    repositoryId: process.env.GITHUB_REPOSITORY_ID ?? "",
    token: process.env.CLOUDFLARE_BUILDS_API_TOKEN ?? "",
  });
  console.log(`Cloudflare production build watch paths: ${status} (verified)`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof SyncError ? error.message : "Cloudflare Builds sync failed");
    process.exitCode = 1;
  }
}
