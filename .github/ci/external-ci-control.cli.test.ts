import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { array, createApi, context, object } from "./external-ci-api.ts";
import type { Candidate } from "./external-ci-api.ts";
import {
  inputDiagnostic,
  manualCandidate,
  nativeCandidates,
  prNumber,
} from "./external-ci-input.ts";

const script = fileURLToPath(new URL("./external-ci-control.ts", import.meta.url));
const detector = fileURLToPath(new URL("./check-paths.sh", import.meta.url));
const routing = fileURLToPath(new URL("./external-ci-input.ts", import.meta.url));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function setupGit(root: string) {
  const origin = join(root, "origin");
  mkdirSync(origin);
  git(origin, "init", "-b", "main");
  git(origin, "config", "user.name", "CI test");
  git(origin, "config", "user.email", "ci@example.invalid");
  mkdirSync(join(origin, ".github", "ci"), { recursive: true });
  mkdirSync(join(origin, "docs"));
  copyFileSync(detector, join(origin, ".github", "ci", "check-paths.sh"));
  writeFileSync(join(origin, "docs", "base.md"), "base\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "initial");
  git(origin, "switch", "-c", "feature");
  writeFileSync(join(origin, "docs", "feature.md"), "feature\n");
  git(origin, "add", ".");
  const head = (() => {
    git(origin, "commit", "-m", "feature");
    return git(origin, "rev-parse", "HEAD");
  })();
  git(origin, "switch", "main");
  writeFileSync(join(origin, "docs", "advance.md"), "advance\n");
  git(origin, "add", ".");
  git(origin, "commit", "-m", "advance base");
  const base = git(origin, "rev-parse", "HEAD");
  git(origin, "switch", "-c", "merge-candidate");
  git(origin, "merge", "--no-ff", "feature", "-m", "synthetic candidate");
  const merge = git(origin, "rev-parse", "HEAD");
  git(origin, "update-ref", "refs/pull/1/merge", merge);
  git(origin, "switch", "main");
  const checkout = join(root, "trusted");
  git(root, "clone", "-b", "main", origin, checkout);
  return {
    origin,
    checkout,
    candidate: { number: 1, head, base, merge, trusted: true, release: false } satisfies Candidate,
  };
}

function readState(path: string) {
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  return object(value);
}

// Only GitHub transport is replaced. The CLI, event parsing, gh arguments,
// pagination, real merge refs, trusted detector and status writes are real.
await test("CLI completed event uses real merge parents and paginated GitHub evidence without executing candidate code", () => {
  const root = mkdtempSync(join(tmpdir(), "veylo-cli-contract-"));
  try {
    const { checkout, candidate } = setupGit(root);
    const stateFile = join(root, "state.json");
    const eventFile = join(root, "event.json");
    const bin = join(root, "bin");
    mkdirSync(bin);
    const native = {
      id: 100,
      run_number: 10,
      run_attempt: 1,
      event: "pull_request",
      head_sha: candidate.head,
      path: ".github/workflows/pr-tests.yml",
      display_title: "PR tests [" + candidate.merge + "]",
      status: "completed",
      conclusion: "success",
      updated_at: new Date().toISOString(),
      pull_requests: [{ number: 1, head: { sha: candidate.head }, base: { sha: candidate.base } }],
    };
    writeFileSync(stateFile, JSON.stringify({ candidate, native, statuses: {}, sequence: 0 }));
    writeFileSync(eventFile, JSON.stringify({ workflow_run: native }));
    writeFileSync(
      join(bin, "gh"),
      [
        "#!" + process.execPath,
        'const fs = require("node:fs");',
        "const file = process.env.FAKE_GH_STATE;",
        'const state = JSON.parse(fs.readFileSync(file, "utf8"));',
        "const args = process.argv.slice(2);",
        'if (args[0] !== "api") process.exit(2);',
        'const path = args.find((value) => value.startsWith("repos/example/project/"))?.slice("repos/example/project/".length);',
        'const paged = args.includes("--paginate") && args.includes("--slurp");',
        "const c = state.candidate;",
        "let result;",
        'if (path === "pulls/1") result = {state:"open", head:{sha:c.head,repo:{full_name:"example/project"}},base:{sha:c.base},merge_commit_sha:c.merge,user:{login:"owner"},labels:[]};',
        'else if (path === "actions/runs/100") result = state.native;',
        'else if (path.includes("/attempts/1/jobs?") && paged) result = [{jobs:[]},{jobs:[{name:"unit-tests",conclusion:"success"}]}];',
        'else if (path.includes("pr-tests.yml/runs?") && paged) result = [{workflow_runs:[]},{workflow_runs:[state.native]}];',
        'else if (path.startsWith("commits/") && paged) result = [[], state.statuses[path.split("/")[1]] ?? []];',
        'else if (path.startsWith("statuses/") && args.includes("POST") && args.includes("--input")) {',
        '  const body = JSON.parse(fs.readFileSync(0, "utf8"));',
        '  result = {...body,id:++state.sequence,creator:{login:"github-actions[bot]"},created_at:new Date().toISOString()};',
        '  const sha = path.split("/")[1];',
        "  state.statuses[sha] = [result,...(state.statuses[sha] ?? [])];",
        "  fs.writeFileSync(file,JSON.stringify(state));",
        "} else process.exit(3);",
        "process.stdout.write(JSON.stringify(result));",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const env = {
      ...process.env,
      PATH: bin + ":" + process.env.PATH,
      FAKE_GH_STATE: stateFile,
      GITHUB_REPOSITORY: "example/project",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_RUN_ID: "101",
      GITHUB_EVENT_PATH: eventFile,
      GITHUB_EVENT_NAME: "workflow_run",
      GH_TOKEN: "fake",
      EXTERNAL_CIRCLE_TOKEN: "",
      EXTERNAL_SEMAPHORE_TOKEN: "",
      EXTERNAL_SEMAPHORE_PROJECT: "",
    };
    const run = (argument = "1", event = "workflow_run") =>
      spawnSync(process.execPath, ["--experimental-strip-types", script, argument], {
        cwd: checkout,
        env: { ...env, GITHUB_EVENT_NAME: event },
        encoding: "utf8",
        timeout: 30000,
      });
    const routed = spawnSync(process.execPath, ["--experimental-strip-types", routing, eventFile], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(routed.status, 0, routed.stderr);
    assert.equal(routed.stdout.trim(), '["1"]');
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const stored = readState(stateFile);
    const statuses = array(object(stored.statuses)[candidate.merge]).map(object);
    assert.equal(
      statuses.find((entry) => entry.context === "veylo/candidate-v1-external-native")?.state,
      "success",
    );
    for (const provider of ["circleci", "semaphore"] as const) {
      assert.equal(
        statuses.find((entry) => entry.context === context("external", provider))?.description,
        "No applicable checks",
      );
    }
    assert.equal(git(checkout, "rev-parse", "HEAD"), candidate.base);
    const second = run();
    assert.equal(second.status, 0, second.stderr);
    assert.equal(readState(stateFile).sequence, stored.sequence);

    writeFileSync(eventFile, JSON.stringify({ inputs: { pr: "1", verify_only: "true" } }));
    const manual = run("1", "workflow_dispatch");
    assert.equal(manual.status, 0, manual.stderr);
    assert.equal(readState(stateFile).sequence, stored.sequence);
    writeFileSync(eventFile, JSON.stringify({ inputs: { pr: "1.0" } }));
    const invalid = run("1.0", "workflow_dispatch");
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid PR number/);
    assert.equal(readState(stateFile).sequence, stored.sequence);

    // The latest native evidence points to a different merge SHA while the
    // PR API lies about its parents. Real git must reject this candidate.
    const bad = {
      ...stored,
      candidate: { ...candidate, merge: candidate.head },
      native: { ...native, display_title: "PR tests [" + candidate.head + "]" },
    };
    writeFileSync(stateFile, JSON.stringify(bad));
    writeFileSync(eventFile, JSON.stringify({ workflow_run: bad.native }));
    const third = run();
    assert.notEqual(third.status, 0);
    const after = readState(stateFile);
    const headStatuses = object(after.statuses)[candidate.head];
    const entries = headStatuses === undefined ? [] : array(headStatuses).map(object);
    assert.ok(
      !entries.some(
        (entry) => entry.context === context("external", "circleci") && entry.state === "success",
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("selection uses the trusted detector, never the candidate's modified script", () => {
  const root = mkdtempSync(join(tmpdir(), "veylo-trusted-detector-"));
  try {
    const { origin, checkout, candidate } = setupGit(root);
    git(origin, "switch", "feature");
    writeFileSync(
      join(origin, ".github", "ci", "check-paths.sh"),
      "#!/usr/bin/env bash\nexit 99\n",
    );
    git(origin, "add", ".");
    git(origin, "commit", "-m", "candidate changes detector");
    const head = git(origin, "rev-parse", "HEAD");
    git(origin, "switch", "main");
    git(origin, "switch", "-c", "merge-candidate-2");
    git(origin, "merge", "--no-ff", "feature", "-m", "new synthetic candidate");
    const merge = git(origin, "rev-parse", "HEAD");
    git(origin, "update-ref", "refs/pull/1/merge", merge);
    const api = createApi(
      {
        ...process.env,
        GITHUB_REPOSITORY: "example/project",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "1",
      },
      checkout,
    );
    const selected = api.select({ ...candidate, head, merge });
    assert.ok(selected.has("e2e") && selected.has("coverage"));
    assert.throws(() => api.select({ ...candidate, head: candidate.head, merge }));
    assert.equal(git(checkout, "rev-parse", "HEAD"), candidate.base);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

await test("manual matrix IDs are canonical positive safe integer strings", () => {
  assert.equal(prNumber("231"), 231);
  manualCandidate({ inputs: { pr: "231" } }, "231");
  for (const invalid of [
    "231.0",
    "1.5",
    "-1",
    "0",
    "01",
    "1e2",
    " 1",
    "231\n",
    "",
    "9007199254740992",
    231,
  ]) {
    assert.throws(() => prNumber(invalid), /Invalid PR number/);
  }
  assert.throws(() => manualCandidate({ inputs: { pr: "232" } }, "231"), /PR input mismatch/);
  const sha = "a".repeat(40);
  assert.throws(
    () => manualCandidate({ inputs: { pr: "weekly:" + sha } }, "weekly:" + sha),
    /Invalid PR number/,
  );
  manualCandidate({ inputs: { pr: "", weekly_sha: sha } }, "weekly:" + sha);
  assert.throws(
    () => manualCandidate({ inputs: { pr: "231", weekly_sha: sha } }, "weekly:" + sha),
    /PR input mismatch/,
  );
  assert.equal(inputDiagnostic(new Error("secret payload")), "Controller operation failed");
});

await test("webhook routing normalizes JSON numeric PR IDs and rejects unrelated workflows", () => {
  const native = {
    event: "pull_request",
    path: ".github/workflows/pr-tests.yml",
    pull_requests: [{ number: 231.0 }],
  };
  assert.deepEqual(nativeCandidates({ workflow_run: native }), ["231"]);
  assert.deepEqual(
    nativeCandidates({
      workflow_run: { ...native, path: ".github/workflows/release-candidate.yml" },
    }),
    ["231"],
  );
  for (const number of [1.5, -1, 0, 9007199254740992, "231"]) {
    assert.throws(
      () => nativeCandidates({ workflow_run: { ...native, pull_requests: [{ number }] } }),
      /Invalid PR number/,
    );
  }
  for (const run of [
    { ...native, path: ".github/workflows/unrelated.yml" },
    { ...native, event: "push" },
  ]) {
    assert.throws(() => nativeCandidates({ workflow_run: run }), /Unexpected workflow/);
  }
});
