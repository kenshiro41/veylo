import { execFileSync } from "node:child_process";
import {
  latestRun,
  mergedReleaseHead,
  mergedRunCandidate,
  requireReleaseJobs,
  requireSameReleaseTree,
  sameCandidate,
  sameRun,
} from "../.github/ci/native-release-evidence.ts";
import { isRecord } from "../.github/ci/record.ts";

const repository = "kenshiro41/veylo";
const apiRoot = "https://api.github.com/repos/" + repository;

function object(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) throw new Error("Invalid GitHub release response");
  return input;
}

function list(input: unknown): unknown[] {
  if (!Array.isArray(input)) throw new Error("Invalid GitHub release list");
  return input;
}

async function request(path: string) {
  const token = process.env.VEYLO_RELEASE_GITHUB_TOKEN;
  const response = await fetch(apiRoot + path, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "veylo-release-verification",
      ...(token ? { Authorization: "Bearer " + token } : {}),
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("GitHub release evidence unavailable: " + response.status);
  const data: unknown = await response.json();
  return { data, next: response.headers.get("link")?.includes('rel="next"') ?? false };
}

async function get(path: string): Promise<unknown> {
  return (await request(path)).data;
}

async function pages(path: string): Promise<unknown[]> {
  const output: unknown[] = [];
  const separator = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= 10; page++) {
    const result = await request(path + separator + "per_page=100&page=" + page);
    output.push(result.data);
    if (!result.next) return output;
  }
  throw new Error("GitHub release evidence pagination limit exceeded");
}

export function requireProductionContext(env: NodeJS.ProcessEnv, commit: string): void {
  if (
    env.GITHUB_ACTIONS !== "true" ||
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
    env.GITHUB_REF !== "refs/heads/main" ||
    env.GITHUB_WORKFLOW_REF !==
      repository + "/.github/workflows/deploy-production.yml@refs/heads/main" ||
    env.GITHUB_SHA !== commit ||
    env.VEYLO_PRODUCTION_CUTOVER !== "true"
  ) {
    throw new Error("Production deployment requires the serialized main workflow and verified cutover");
  }
}

function checkoutSha(root: string): string {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const commit = git("rev-parse", "HEAD");
  if (!/^[0-9a-f]{40}$/.test(commit) || git("status", "--porcelain")) {
    throw new Error("Release requires an unchanged Git checkout");
  }
  requireProductionContext(process.env, commit);
  return commit;
}

async function requireCurrentMain(commit: string) {
  const main = object(await get("/git/ref/heads/main"));
  if (object(main.object).sha !== commit) throw new Error("Release is not current main");
}

async function releasePull(commit: string) {
  const associated = (await pages("/commits/" + commit + "/pulls")).flatMap(list).map(object);
  const matches = associated.filter((pull) => pull.merge_commit_sha === commit);
  if (matches.length !== 1) throw new Error("Expected one merged release PR for main");
  const number = matches[0].number;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1) {
    throw new Error("Invalid release PR number");
  }
  return "/pulls/" + number;
}

export async function verifyProductionRelease(root: string): Promise<void> {
  const commit = checkoutSha(root);
  await requireCurrentMain(commit);
  const pullPath = await releasePull(commit);
  const release = mergedReleaseHead(await get(pullPath), commit, repository);
  const runsPath = "/actions/workflows/pr-tests.yml/runs?event=pull_request&head_sha=" + release.head;
  const runs = await pages(runsPath);
  const candidate = mergedRunCandidate(runs, release);
  const run = latestRun(runs, candidate);
  const jobsPath = "/actions/runs/" + run.id + "/attempts/" + run.attempt + "/jobs";
  requireReleaseJobs(await pages(jobsPath));
  const synthetic = await get("/git/commits/" + candidate.merge);
  const deployed = await get("/git/commits/" + commit);
  requireSameReleaseTree(candidate, synthetic, deployed, commit);
  const current = mergedReleaseHead(await get(pullPath), commit, repository);
  const currentRuns = await pages(runsPath);
  const latestCandidate = mergedRunCandidate(currentRuns, current);
  const latest = latestRun(currentRuns, latestCandidate);
  if (!sameCandidate(candidate, latestCandidate) || !sameRun(run, latest)) {
    throw new Error("Release evidence changed during verification");
  }
  await requireCurrentMain(commit);
  console.log("Verified production release " + commit + " at " + run.id + "." + run.attempt);
}
