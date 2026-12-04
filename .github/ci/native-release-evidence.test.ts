import assert from "node:assert/strict";
import { test } from "node:test";
import {
  latestRun,
  readCandidate,
  requireReleaseJobs,
  sameCandidate,
  sameRun,
} from "./native-release-evidence.ts";

const repository = "example/project";
const head = "a".repeat(40);
const base = "b".repeat(40);
const merge = "c".repeat(40);
const pull = {
  number: 1,
  state: "open",
  head: { sha: head, repo: { full_name: repository } },
  base: { sha: base, ref: "main", repo: { full_name: repository } },
  merge_commit_sha: merge,
  labels: [{ name: "release-candidate" }],
};
const candidate = readCandidate(pull, 1, repository);
const run = {
  id: 1,
  run_number: 2,
  run_attempt: 1,
  event: "pull_request",
  head_sha: head,
  display_title: "PR tests [" + merge + "]",
  status: "completed",
  conclusion: "success",
  pull_requests: [{ number: 1, head: { sha: head }, base: { sha: base } }],
};
const jobs = [
  { name: "prepare", conclusion: "success", steps: [] },
  {
    name: "native-required",
    conclusion: "success",
    steps: [{ name: "Require full release verification", conclusion: "success" }],
  },
];

await test("requires live release label and same candidate", () => {
  assert.throws(() => readCandidate({ ...pull, labels: [] }, 1, repository));
  assert.throws(() => readCandidate({ ...pull, state: "closed" }, 1, repository));
  const changed = readCandidate({ ...pull, merge_commit_sha: "d".repeat(40) }, 1, repository);
  assert.equal(sameCandidate(candidate, changed), false);
});

await test("checks newest full candidate run, ignoring unrelated metadata events", () => {
  const ignored = {
    ...run,
    id: 2,
    run_number: 3,
    display_title: "Ignored label event [" + merge + "]",
  };
  const edited = {
    ...ignored,
    id: 4,
    run_number: 5,
    display_title: "Ignored metadata event [" + merge + "]",
  };
  const result = latestRun([{ workflow_runs: [edited, ignored, run] }], candidate);
  assert.equal(result.id, run.id);
  const newer = { ...run, id: 3, run_number: 4, status: "in_progress" };
  assert.throws(() => latestRun([{ workflow_runs: [run, newer] }], candidate));
  const cancelled = { ...newer, status: "completed", conclusion: "cancelled" };
  assert.throws(() => latestRun([{ workflow_runs: [run, cancelled] }], candidate));
  const retry = latestRun([{ workflow_runs: [{ ...run, run_attempt: 2 }] }], candidate);
  assert.equal(sameRun(result, retry), false);
});

await test("requires explicit release success in the selected attempt", () => {
  requireReleaseJobs([{ jobs }]);
  const normal = jobs.map((job) =>
    job.name === "native-required"
      ? { ...job, steps: [{ name: "Require full release verification", conclusion: "skipped" }] }
      : job,
  );
  assert.throws(() => requireReleaseJobs([{ jobs: normal }]));
  assert.throws(() => requireReleaseJobs([{ jobs: jobs.slice(1) }]));
  assert.throws(() => requireReleaseJobs([{ jobs: [...jobs, jobs[0]] }]));
});
