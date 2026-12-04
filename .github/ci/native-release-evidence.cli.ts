import { execFileSync } from "node:child_process";
import {
  latestRun,
  readCandidate,
  requireReleaseJobs,
  sameCandidate,
  sameRun,
} from "./native-release-evidence.ts";

function github(path: string, paginate = false): unknown {
  const args = ["api", ...(paginate ? ["--paginate", "--slurp"] : []), path];
  const value: unknown = JSON.parse(execFileSync("gh", args, { encoding: "utf8" }));
  return value;
}

const repository = process.env.GITHUB_REPOSITORY ?? "";
const input = process.argv[2] ?? "";
const number = Number(input);
if (!/^[1-9]\d*$/.test(input) || !Number.isSafeInteger(number)) {
  throw new Error("A positive PR number is required");
}
const pullPath = "repos/" + repository + "/pulls/" + number;
const candidate = readCandidate(github(pullPath), number, repository);
const query = "event=pull_request&head_sha=" + candidate.head + "&per_page=100";
const runsPath = "repos/" + repository + "/actions/workflows/pr-tests.yml/runs?" + query;
const run = latestRun(github(runsPath, true), candidate);
const jobsPath = "repos/" + repository + "/actions/runs/" + run.id;
const attemptPath = jobsPath + "/attempts/" + run.attempt + "/jobs?per_page=100";
requireReleaseJobs(github(attemptPath, true));
const current = readCandidate(github(pullPath), number, repository);
const latest = latestRun(github(runsPath, true), current);
if (!sameCandidate(candidate, current) || !sameRun(run, latest)) {
  throw new Error("Release evidence changed during verification");
}
if (!sameCandidate(current, readCandidate(github(pullPath), number, repository))) {
  throw new Error("Release candidate changed during verification");
}
console.log("Verified release candidate " + current.merge + " at " + run.id + "." + run.attempt);
