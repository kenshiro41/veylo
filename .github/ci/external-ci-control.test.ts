import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import {
  context,
  createApi,
  decodeRun,
  failureClass,
  array,
  object,
  ProviderHttpError,
  request,
  weeklyContext,
} from "./external-ci-api.ts";
import type { Api, Candidate, JsonObject, Profile, Provider } from "./external-ci-api.ts";
import { cancelCircleV3 } from "./external-ci-circle-v3.ts";
import { runController } from "./external-ci-control.ts";
import {
  circleState,
  prepareCircle,
  prepareSemaphore,
  semaphoreState,
} from "./external-ci-provider.ts";

const merge = "a".repeat(40);
const base = "b".repeat(40);
const head = "c".repeat(40);
const project = "11111111-1111-1111-1111-111111111111";
const circleId = "22222222-2222-2222-2222-222222222222";
const circleDefinition = "55555555-5555-5555-5555-555555555555";
const workflowId = "33333333-3333-3333-3333-333333333333";
const pipelineId = "44444444-4444-4444-4444-444444444444";
const epoch = 1800000000;
const externalNative = "veylo/candidate-v1-external-native";
const externalCircle = context("external", "circleci");
const externalSemaphore = context("external", "semaphore");
const iso = (time: number) => new Date(time * 1000).toISOString();

const idFor = (n: number) => "00000000-0000-0000-0000-" + String(n).padStart(12, "0");

type ProviderOutcome = "success" | "pending" | "failure";

const resource = (id: string, attributes: JsonObject, references: JsonObject) => ({
  id,
  attributes,
  references,
});
const fixturePhase = (state: unknown) =>
  state === "running" || state === "pending" ? "started" : "ended";
const fixtureOutcome = (state: unknown) =>
  state === "success" ? "succeeded" : state === "failure" ? "failed" : null;

function fixture() {
  let clock = epoch;
  let nextId = 0;
  let revision = merge;
  let baseSha = base;
  let headSha = head;
  let trusted = true;
  let release = false;
  let closed = false;
  let outcome: ProviderOutcome = "success";
  let providerSha = merge;
  let providerProject = project;
  let providerFile = "external-pr.yml";
  let weeklyCreated = epoch;
  let weeklyDone = epoch + 600;
  let failCircleResponse = false;
  let failCircleIdWrite = false;
  let failIntent = false;
  let loseIntentResponse = false;
  let failUnsentRestore = false;
  let intentResponseLost = false;
  let failRunList = false;
  let selection = new Set(["e2e", "coverage"]);
  let selectionAdvance = 0;
  let selectCount = 0;
  let jobConclusion = "success";
  let jobsMissing = false;
  let jobsDuplicate = false;
  let onIntent: ((provider: Provider) => void) | undefined;
  let onYaml: (() => void) | undefined;
  let onPull: (() => void) | undefined;
  let yamlFailure = false;
  let nativeRuns: JsonObject[] = [];
  const statuses = new Map<string, JsonObject[]>();
  const launches: { provider: Provider; body: JsonObject }[] = [];
  const cancellations: string[] = [];
  const circleRuns = new Map<string, JsonObject>();
  const circleJobs = new Map<string, { name: string; pipeline: string }>();
  const circleOutcomes = new Map<string, ProviderOutcome>();
  const semaphoreOutcomes = new Map<string, ProviderOutcome>();
  const semaphoreRuns = new Map<string, { workflow: string; body: JsonObject }>();
  function setStatus(
    candidateSha: string,
    name: string,
    {
      state,
      description,
      creator = "github-actions[bot]",
      created = clock,
      targetUrl = api.targetUrl,
    }: {
      state: string;
      description: string;
      creator?: string;
      created?: number;
      targetUrl?: string;
    },
  ) {
    const value = {
      id: ++nextId,
      context: name,
      state,
      description,
      created_at: iso(created),
      creator: { login: creator },
      target_url: targetUrl,
    };
    statuses.set(candidateSha, [value, ...(statuses.get(candidateSha) ?? [])]);
    return value;
  }
  function status(name: string, candidateSha = revision) {
    return statuses
      .get(candidateSha)
      ?.find(
        (item) => item.context === name && object(item.creator).login === "github-actions[bot]",
      );
  }
  function makeRun({
    profile = "external",
    id = 10,
    attempt = 1,
    conclusion = "success",
    updated = clock,
    runStatus = "completed",
  }: {
    profile?: Profile;
    id?: number;
    attempt?: number;
    conclusion?: string;
    updated?: number;
    runStatus?: string;
  } = {}) {
    const path = profile === "external" ? "pr-tests.yml" : "release-candidate.yml";
    return {
      id,
      run_number: id,
      run_attempt: attempt,
      event: "pull_request",
      head_sha: headSha,
      path: ".github/workflows/" + path,
      display_title:
        (profile === "external" ? "PR tests" : "Release candidate checks") + " [" + revision + "]",
      status: runStatus,
      conclusion,
      updated_at: iso(updated),
      pull_requests: [{ number: 1, head: { sha: headSha }, base: { sha: baseSha } }],
    };
  }
  function checkStatusWrite(body: JsonObject): void {
    if (body.context !== externalCircle) return;
    if (
      (failCircleIdWrite && String(body.description).startsWith("circle3:")) ||
      (failIntent && body.description === "Dispatching")
    )
      throw new Error("Write failed");
    if (
      failUnsentRestore &&
      intentResponseLost &&
      String(body.description).startsWith("Awaiting dispatch ")
    )
      throw new Error("Restore failed");
  }

  function writeStatus(path: string, body: JsonObject) {
    checkStatusWrite(body);
    const writtenStatus = setStatus(path.slice(9), String(body.context), {
      state: String(body.state),
      description: String(body.description),
      targetUrl: String(body.target_url),
    });
    if (body.description === "Dispatching") {
      onIntent?.(String(body.context).endsWith("-circleci") ? "circleci" : "semaphore");
      if (body.context === externalCircle && loseIntentResponse) {
        intentResponseLost = true;
        throw new Error("Intent response lost");
      }
    }
    return writtenStatus;
  }

  function circlePipeline(pipeline: string) {
    if (pipeline !== circleId && !circleRuns.has(pipeline))
      throw new Error("Unknown Circle pipeline");
    return { vcs: { revision: providerSha }, project_slug: "gh/example/project", errors: [] };
  }

  function circleWorkflows(pipeline: string) {
    const launch = circleRuns.get(pipeline);
    if (!launch && pipeline !== circleId) throw new Error("Unknown Circle pipeline");
    const params = launch === undefined ? undefined : object(launch.parameters);
    const result = circleOutcomes.get(pipeline) ?? outcome;
    const names = [
      ...(params?.run_browser !== false ? ["external-browser"] : []),
      ...(params?.run_storybook === true ? ["external-storybook"] : []),
    ];
    const items = names.map((name, index) => {
      const id =
        pipeline === circleId ? circleId : pipeline.slice(0, -2) + (index === 0 ? "a1" : "a2");
      // Workflow IDs differ even when provider pipeline checks differ.
      const unique =
        pipeline === circleId
          ? id
          : pipeline.slice(0, 19) + (index === 0 ? "a111-" : "a222-") + pipeline.slice(-12);
      circleJobs.set(unique, {
        pipeline,
        name: name === "external-browser" ? "browser-checks" : "storybook-checks",
      });
      return { id: unique, name, status: result === "pending" ? "running" : result };
    });
    return { items, next_page_token: null };
  }

  function circleJob(id: string) {
    const job = circleJobs.get(id);
    if (!job) throw new Error("Unknown Circle workflow");
    return {
      items: [{ name: job.name, status: circleOutcomes.get(job.pipeline) ?? outcome }],
      next_page_token: null,
    };
  }

  function validateSemaphoreYaml() {
    onYaml?.();
    if (yamlFailure) throw new Error("YAML validation unavailable");
    return {};
  }

  function semaphoreWorkflow(id: string) {
    const pair = [...semaphoreRuns.entries()].find(([, run]) => run.workflow === id);
    if (!pair && id !== workflowId) throw new Error("Unknown Semaphore workflow");
    return {
      workflow: {
        wf_id: id,
        commit_sha: providerSha,
        project_id: providerProject,
        initial_ppl_id: pair?.[0] ?? pipelineId,
      },
    };
  }

  function semaphorePipeline(id: string) {
    if (id !== pipelineId && !semaphoreRuns.has(id)) throw new Error("Unknown Semaphore pipeline");
    const result = semaphoreOutcomes.get(id) ?? outcome;
    return {
      pipeline: {
        commit_sha: providerSha,
        project_id: providerProject,
        ppl_id: id,
        working_directory: ".semaphore",
        wf_id: semaphoreRuns.get(id)?.workflow ?? workflowId,
        yaml_file_name: providerFile,
        state: result === "pending" ? "running" : "done",
        result: result === "success" ? "passed" : "failed",
        branch_name: "main",
        created_at: iso(weeklyCreated),
        done_at: iso(weeklyDone),
      },
    };
  }

  nativeRuns = [makeRun()];
  async function circleV3(path: string, body?: JsonObject): Promise<unknown> {
    const projectRef = { project: { id: project } };
    if (path.startsWith("v3/runs?") && body) {
      const attributes = object(object(body.data).attributes);
      assert.equal(object(object(object(body.data).references).pipeline).id, circleDefinition);
      assert.equal(object(attributes.config).branch, "pull/1/merge");
      assert.equal(object(attributes.checkout).branch, "pull/1/merge");
      launches.push({ provider: "circleci", body: attributes });
      if (failCircleResponse) throw new Error("Response lost");
      const id = idFor(launches.length);
      circleRuns.set(id, attributes);
      return { data: { id } };
    }
    if (path.startsWith("v3/runs/")) {
      const id = path.split("/")[2];
      const runOutcome = circleOutcomes.get(id) ?? outcome;
      return {
        data: resource(
          id,
          {
            phase: fixturePhase(runOutcome),
            current_outcome: fixtureOutcome(runOutcome),
            errors: [],
          },
          {
            ...projectRef,
            pipeline: { id: circleDefinition },
            event: {
              attributes: {
                vcs: {
                  revision: providerSha.slice(0, 12),
                  commit: { url: "https://github.com/example/project/commit/" + providerSha },
                },
              },
            },
          },
        ),
      };
    }
    if (path.startsWith("v3/workflows?")) {
      const id = new URLSearchParams(path.split("?")[1]).get("filter[run_id]");
      assert.ok(id);
      return {
        data: circleWorkflows(id).items.map((item) =>
          resource(
            item.id,
            {
              name: item.name,
              phase: fixturePhase(item.status),
              outcome: fixtureOutcome(item.status),
            },
            { ...projectRef, run: { id } },
          ),
        ),
        page: { next: null },
      };
    }
    if (path.startsWith("v3/jobs?")) {
      const id = new URLSearchParams(path.split("?")[1]).get("filter[workflow_id]");
      assert.ok(id);
      return {
        data: circleJob(id).items.map((item) =>
          resource(
            circleId,
            {
              name: item.name,
              phase: fixturePhase(item.status),
              outcome: fixtureOutcome(item.status),
            },
            { ...projectRef, workflow: { id } },
          ),
        ),
        page: { next: null },
      };
    }
    if (path.endsWith("/cancel")) {
      cancellations.push(path);
      return {};
    }
    throw new Error("Unexpected CircleCI v3 path " + path);
  }

  async function circleLegacy(path: string, body?: JsonObject): Promise<unknown> {
    if (path.startsWith("project/") && body) {
      launches.push({ provider: "circleci", body });
      if (failCircleResponse) throw new Error("Response lost");
      const id = idFor(launches.length);
      circleRuns.set(id, body);
      return { id };
    }
    if (path.endsWith("/cancel")) {
      cancellations.push(path);
      return {};
    }
    const pipeline = path.split("/")[1];
    if (path.startsWith("pipeline/") && !path.endsWith("/workflow"))
      return circlePipeline(pipeline);
    if (path.endsWith("/workflow")) return circleWorkflows(pipeline);
    if (path.endsWith("/job")) return circleJob(pipeline);
    throw new Error("Unexpected CircleCI path " + path);
  }

  const api: Api = {
    repository: "example/project",
    targetUrl: "https://github.com/example/project/actions/runs/1",
    now: () => clock,
    github: async (path, body) => {
      if (path === "pulls/1") {
        onPull?.();
        return {
          state: closed ? "closed" : "open",
          head: { sha: headSha, repo: { full_name: trusted ? "example/project" : "fork/project" } },
          base: { sha: baseSha },
          merge_commit_sha: revision,
          user: { login: "owner" },
          labels: release ? [{ name: "release-candidate" }] : [],
        };
      }
      if (path.startsWith("statuses/") && body) return writeStatus(path, body);
      if (path.includes("/jobs?"))
        return {
          jobs: [
            { name: "unit-tests", conclusion: jobConclusion },
            { name: "release-github", conclusion: jobConclusion },
          ],
        };
      const run = nativeRuns.find((value) => path === "actions/runs/" + value.id);
      if (run) return run;
      throw new Error("Unexpected GitHub path " + path);
    },
    pages: async (path) => {
      if (path.startsWith("commits/")) return [statuses.get(path.split("/")[1]) ?? []];
      if (path.includes("/jobs?")) {
        const jobs = jobsMissing
          ? []
          : [
              { name: "unit-tests", conclusion: jobConclusion },
              { name: "release-github", conclusion: jobConclusion },
            ];
        return [{ jobs: jobsDuplicate ? [...jobs, ...jobs] : jobs }];
      }
      if (path.includes("/runs?")) {
        if (failRunList && path.includes("pr-tests.yml")) throw new Error("List unavailable");
        return [
          {
            workflow_runs: nativeRuns.filter((run) =>
              path.includes(String(run.path).split("/").at(-1) ?? ""),
            ),
          },
        ];
      }
      throw new Error("Unexpected page " + path);
    },
    circleProject: project,
    circlePipeline: circleDefinition,
    circle: async (path, body) =>
      path.startsWith("v3/") ? circleV3(path, body) : circleLegacy(path, body),
    semaphore: async (path, body) => {
      if (path === "yaml") return validateSemaphoreYaml();
      if (path === "plumber-workflows" && body) {
        launches.push({ provider: "semaphore", body });
        const workflow = idFor(launches.length * 2 + 100);
        const pipeline = idFor(launches.length * 2 + 101);
        semaphoreRuns.set(pipeline, { workflow, body });
        return { workflow_id: workflow, pipeline_id: pipeline };
      }
      if (path.endsWith("/terminate")) {
        cancellations.push(path);
        return {};
      }
      const id = path.split("/")[1];
      if (path.startsWith("plumber-workflows/")) return semaphoreWorkflow(id);
      if (path.startsWith("pipelines/") && !path.includes("?")) return semaphorePipeline(id);
      if (path.endsWith("?detailed=true"))
        return {
          blocks: [{ name: "Quality", jobs: [{ name: "quality-checks", result: "PASSED" }] }],
        };
      throw new Error("Unexpected Semaphore path " + path);
    },
    git: (args) => (args[0] === "rev-parse" ? revision : "pipeline YAML"),
    select: (_candidate: Candidate) => {
      selectCount++;
      clock += selectionAdvance;
      return selection;
    },
  };
  return {
    api,
    launches,
    cancellations,
    status,
    setStatus,
    makeRun,
    selected: () => selectCount,
    setRuns: (...runs: JsonObject[]) => {
      nativeRuns = runs;
    },
    setClock: (value: number) => {
      clock = value;
    },
    setOutcome: (value: ProviderOutcome) => {
      outcome = value;
    },
    setCircleOutcome: (id: string, value: ProviderOutcome) => {
      circleOutcomes.set(id, value);
    },
    setSemaphoreOutcome: (id: string, value: ProviderOutcome) => {
      semaphoreOutcomes.set(id, value);
    },
    setCandidate: (sha: string, newBase = base, newHead = head) => {
      revision = sha;
      baseSha = newBase;
      headSha = newHead;
      providerSha = sha;
    },
    setRelease: (value: boolean) => {
      release = value;
    },
    setTrusted: (value: boolean) => {
      trusted = value;
    },
    setClosed: () => {
      closed = true;
    },
    setSelection: (...checks: string[]) => {
      selection = new Set(checks);
    },
    setSelectionAdvance: (value: number) => {
      selectionAdvance = value;
    },
    setProviderSha: (value: string) => {
      providerSha = value;
    },
    setProviderProject: (value: string) => {
      providerProject = value;
    },
    setWeekly: (created: number, done: number) => {
      providerFile = "external-release.yml";
      weeklyCreated = created;
      weeklyDone = done;
    },
    setJobConclusion: (value: string) => {
      jobConclusion = value;
    },
    setJobsMissing: (value: boolean) => {
      jobsMissing = value;
    },
    setJobsDuplicate: (value: boolean) => {
      jobsDuplicate = value;
    },
    onIntent: (hook?: (provider: Provider) => void) => {
      onIntent = hook;
    },
    onYaml: (hook?: () => void) => {
      onYaml = hook;
    },
    onPull: (hook?: () => void) => {
      onPull = hook;
    },
    setYamlFailure: (value: boolean) => {
      yamlFailure = value;
    },
    loseResponse: () => {
      failCircleResponse = true;
    },
    loseId: () => {
      failCircleIdWrite = true;
    },
    loseIntent: () => {
      failIntent = true;
    },
    setLoseIntentResponse: (value: boolean) => {
      loseIntentResponse = value;
    },
    setFailUnsentRestore: (value: boolean) => {
      failUnsentRestore = value;
    },
    failRunList: () => {
      failRunList = true;
    },
    run: (event = "workflow_dispatch", payload: JsonObject = {}, argument = "1") =>
      runController(api, project, argument, {
        event,
        payload:
          event === "workflow_dispatch"
            ? { ...payload, inputs: { pr: argument, ...object(payload.inputs ?? {}) } }
            : payload,
      }),
  };
}

await test("GitHub failure, cancellation, skipped job and controller delay never launch external checks", async () => {
  const f = fixture();
  for (const conclusion of ["failure", "cancelled"]) {
    f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 1, conclusion }));
    await f.run();
    assert.equal(f.launches.length, 0);
    assert.equal(f.status(externalCircle), undefined);
    assert.equal(f.status(externalNative)?.state, "failure");
  }
  f.setRuns(
    f.makeRun({
      profile: "external",
      id: 10,
      attempt: 2,
      conclusion: "success",
      updated: epoch,
      runStatus: "in_progress",
    }),
  );
  await f.run();
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalNative)?.state, "pending");
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 3 }));
  f.setJobConclusion("skipped");
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 0);
  f.setJobConclusion("success");
  await f.run();
  assert.equal(f.launches.length, 2);
});

await test("native reruns and another run on the same candidate reuse success without selection or POST", async () => {
  const f = fixture();
  await f.run();
  const success = f.status(externalCircle);
  assert.equal(success?.state, "success");
  for (const [id, attempt, conclusion] of [
    [10, 2, "success"],
    [11, 1, "success"],
    [11, 2, "failure"],
    [11, 3, "cancelled"],
  ] as const) {
    f.setRuns(f.makeRun({ profile: "external", id, attempt, conclusion }));
    await f.run();
    assert.deepEqual(f.status(externalCircle), success);
    assert.equal(f.status(externalNative)?.state, conclusion === "success" ? "success" : "failure");
  }
  await f.run("workflow_run", {
    workflow_run: f.makeRun({ profile: "external", id: 11, attempt: 1 }),
  });
  assert.equal(f.launches.length, 2);
  assert.equal(f.selected(), 1);
});

await test("legacy and forged statuses cannot seed the versioned contract; no checks are explicitly skipped", async () => {
  const f = fixture();
  f.setStatus(merge, "veylo/external-circleci", {
    state: "success",
    description: "No applicable checks",
  });
  f.setStatus(merge, externalCircle, {
    state: "success",
    description: "No applicable checks",
    creator: "untrusted-user",
  });
  f.setSelection();
  await f.run();
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalCircle)?.description, "No applicable checks");
  assert.equal(f.status(externalSemaphore)?.state, "success");
});

await test("release profile uses full independent verification even for an empty PR selection", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setSelection();
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  await f.run();
  assert.equal(f.status(externalCircle)?.description, "No applicable checks");
  assert.equal(f.launches.length, 2);
  const parameters = object(f.launches[0].body.parameters);
  assert.equal(parameters.run_storybook, true);
  assert.equal(parameters.browser_executor, "vm-x64");
  assert.equal(f.status(context("release", "circleci"))?.state, "success");
  assert.equal(f.status(context("release", "semaphore"))?.state, "success");
});

await test("same head with changed base or synthetic SHA cannot adopt native or provider evidence", async () => {
  const f = fixture();
  await f.run();
  f.setCandidate("d".repeat(40));
  await assert.rejects(f.run());
  assert.equal(f.status(externalCircle), undefined);
  f.setCandidate("e".repeat(40), "f".repeat(40));
  await f.run();
  assert.equal(f.status(externalCircle), undefined);
  f.setRuns(f.makeRun({ profile: "external", id: 12 }));
  await f.run();
  assert.equal(f.launches.length, 4);
  assert.equal(f.status(externalCircle)?.state, "success");
});

await test("untrusted candidate never receives provider credentials or launches", async () => {
  const f = fixture();
  f.setTrusted(false);
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalCircle)?.state, "failure");
  assert.equal(f.status(externalSemaphore)?.state, "failure");
});

await test("explicit retry compares terminal ID and does not affect another provider", async () => {
  const f = fixture();
  await f.run();
  const prior = f.status(externalCircle);
  const semaphore = f.status(externalSemaphore);
  const retryRequest = "external-circleci:" + merge + ":" + prior?.id;
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 2, conclusion: "cancelled" }));
  await f.run("workflow_dispatch", { inputs: { retry_external: retryRequest } });
  assert.equal(f.status(externalCircle)?.state, "pending");
  assert.deepEqual(f.status(externalSemaphore), semaphore);
  await assert.rejects(f.run("workflow_dispatch", { inputs: { retry_external: retryRequest } }));
  assert.equal(f.launches.length, 2);
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 3 }));
  await f.run();
  assert.equal(f.launches.length, 3);
  assert.equal(f.status(externalCircle)?.state, "success");
  assert.deepEqual(f.status(externalSemaphore), semaphore);
});

for (const failure of ["response", "ID", "intent"] as const) {
  await test(
    "partial recovery after lost " + failure + " never duplicates a provider POST",
    async () => {
      const f = fixture();
      if (failure === "response") f.loseResponse();
      if (failure === "ID") f.loseId();
      if (failure === "intent") f.loseIntent();
      await assert.rejects(f.run());
      const circleLaunches = failure === "intent" ? 0 : 1;
      assert.equal(
        f.launches.filter((entry) => entry.provider === "circleci").length,
        circleLaunches,
      );
      assert.equal(f.launches.filter((entry) => entry.provider === "semaphore").length, 1);
      await assert.rejects(f.run());
      assert.equal(
        f.launches.filter((entry) => entry.provider === "circleci").length,
        circleLaunches,
      );
      assert.equal(f.launches.filter((entry) => entry.provider === "semaphore").length, 1);
      assert.notEqual(f.status(externalCircle)?.state, "success");
      assert.equal(f.status(externalSemaphore)?.state, "success");
    },
  );
}

await test("recorded pending provider recovers without duplicate dispatch; only missing provider launches", async () => {
  const f = fixture();
  f.setStatus(merge, externalCircle, {
    state: "pending",
    description: "circle:" + circleId + ":b",
  });
  await f.run();
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["semaphore"],
  );
  assert.equal(f.status(externalCircle)?.state, "success");
});

await test("PR recovery failures do not suppress the release profile", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  f.failRunList();
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 2);
  assert.equal(f.status(context("release", "semaphore"))?.state, "success");
});

for (const age of [3600, 7200, 7201, 10800]) {
  for (const statusFirst of [false, true]) {
    await test("dispatch deadline " + age + "s, status first=" + statusFirst, async () => {
      const f = fixture();
      f.setStatus(merge, externalCircle, {
        state: "pending",
        description: "Awaiting dispatch " + (epoch + 7200),
        creator: "github-actions[bot]",
        created: epoch,
      });
      f.setStatus(merge, externalSemaphore, {
        state: "success",
        description: "No applicable checks",
      });
      f.setClock(epoch + age);
      f.setOutcome("pending");
      if (statusFirst) await f.run("status");
      if (age > 7200) {
        await assert.rejects(f.run());
        assert.equal(f.launches.length, 0);
        assert.equal(f.status(externalCircle)?.state, "failure");
      } else {
        await f.run();
        assert.equal(f.launches.length, 1);
        assert.equal(f.status(externalCircle)?.state, "pending");
        await f.run();
        assert.equal(f.launches.length, 1);
      }
    });
  }
}

await test("deadline expiring during candidate selection cannot launch a provider", async () => {
  const f = fixture();
  f.setSelectionAdvance(7201);
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalCircle)?.description, "Timed out: Awaiting dispatch");
});

await test("provider failure, wrong candidate or project, missing workflow and cancellation are not success", async () => {
  const f = fixture();
  const circle = decodeRun("circle:" + circleId + ":b");
  const semaphore = decodeRun("semaphore:" + workflowId + ":" + pipelineId);
  assert.ok(circle?.provider === "circleci" && semaphore?.provider === "semaphore");
  assert.equal(await circleState(f.api, circle, merge), "success");
  assert.equal(await semaphoreState(f.api, project, semaphore, { expected: merge }), "success");
  f.setProviderSha(head);
  assert.equal(await circleState(f.api, circle, merge), "failure");
  assert.equal(await semaphoreState(f.api, project, semaphore, { expected: merge }), "failure");
  f.setProviderSha(merge);
  f.setProviderProject("wrong");
  assert.equal(await semaphoreState(f.api, project, semaphore, { expected: merge }), "failure");
  f.setProviderProject(project);
  f.setOutcome("pending");
  assert.equal(await circleState(f.api, circle, merge), "pending");
  f.setOutcome("failure");
  assert.equal(await circleState(f.api, circle, merge), "failure");
  assert.equal(await semaphoreState(f.api, project, semaphore, { expected: merge }), "failure");
  assert.equal(decodeRun("circle:" + circleId + ":b:extra"), undefined);
});

await test("ambiguous launch performs a read-only lookup without adopting or resending execution", async () => {
  const f = fixture();
  const original = f.api.circle;
  let lookups = 0;
  f.loseResponse();
  f.api.circle = async (path, body) => {
    if (path.startsWith("v3/runs?") && body === undefined) {
      assert.equal(body, undefined);
      lookups++;
      return {
        data: [
          {
            id: circleId,
            attributes: { created_at: iso(epoch) },
            references: {
              project: { id: project },
              pipeline: { id: circleDefinition },
              event: { attributes: { vcs: { revision: merge } } },
            },
          },
        ],
        page: { next: null },
      };
    }
    return original(path, body);
  };
  await assert.rejects(f.run());
  assert.equal(lookups, 1);
  assert.equal(f.status(externalCircle)?.state, "failure");
  await assert.rejects(f.run());
  assert.equal(f.launches.filter((entry) => entry.provider === "circleci").length, 1);
  assert.equal(f.status(externalSemaphore)?.state, "success");
});

for (const mode of ["long-history", "repeated-cursor", "rate-limited", "timeout"] as const) {
  await test(
    "bounded ambiguous dispatch diagnostic preserves other provider: " + mode,
    async () => {
      const f = fixture();
      const original = f.api.circle;
      let lookups = 0;
      let diagnosticSignal: AbortSignal | undefined;
      f.loseResponse();
      f.api.circle = async (path, body, signal) => {
        if (!path.startsWith("v3/runs?") || body !== undefined) return original(path, body);
        assert.ok(signal);
        if (diagnosticSignal) assert.equal(signal, diagnosticSignal);
        diagnosticSignal = signal;
        lookups++;
        assert.ok(path.includes("page[limit]=20"));
        if (mode === "rate-limited") throw new ProviderHttpError(429);
        if (mode === "timeout") throw new DOMException("private timeout", "TimeoutError");
        return {
          data: Array.from({ length: 20 }, (_, index) => ({
            id: idFor(index + 100),
            attributes: { created_at: iso(epoch - 3600) },
            references: {
              project: { id: project },
              pipeline: { id: circleDefinition },
              event: { attributes: { vcs: { revision: merge } } },
            },
          })),
          page: { next: mode === "repeated-cursor" ? "same" : "page-" + lookups },
        };
      };
      await assert.rejects(f.run());
      assert.equal(lookups, mode === "long-history" || mode === "repeated-cursor" ? 2 : 1);
      assert.equal(f.status(externalCircle)?.state, "failure");
      assert.equal(f.status(externalSemaphore)?.state, "success");
      await assert.rejects(f.run());
      assert.equal(f.launches.filter((entry) => entry.provider === "circleci").length, 1);
    },
  );
}

function corruptCircleIdentity(raw: unknown, field: string): JsonObject {
  const item = object(raw);
  if (field === "id") return { ...item, id: pipelineId };
  return { ...item, references: { ...object(item.references), [field]: { id: pipelineId } } };
}

await test("CircleCI v3 rejects conflicting run and linked workflow/job identity", async () => {
  for (const [endpoint, field] of [
    ["run", "id"],
    ["run", "project"],
    ["run", "pipeline"],
    ["workflow", "run"],
    ["workflow", "project"],
    ["job", "workflow"],
    ["job", "project"],
  ] as const) {
    const f = fixture();
    const run = decodeRun("circle3:" + circleId + ":b");
    assert.ok(run?.provider === "circleci");
    const original = f.api.circle;
    f.api.circle = async (path, body) => {
      const response = object(await original(path, body));
      const matches =
        endpoint === "run" ? path.startsWith("v3/runs/") : path.startsWith("v3/" + endpoint + "s?");
      if (!matches) return response;
      return {
        ...response,
        data: Array.isArray(response.data)
          ? response.data.map((raw) => corruptCircleIdentity(raw, field))
          : corruptCircleIdentity(response.data, field),
      };
    };
    assert.equal(await circleState(f.api, run, merge), "failure", endpoint + "." + field);
  }
});

for (const unavailable of ["rate-limited", "timeout", "invalid-schema"] as const) {
  await test(
    "CircleCI v3 controller preserves confirmed browser failure before unavailable storybook: " +
      unavailable,
    async () => {
      const f = fixture();
      f.setSelection("e2e", "storybook", "coverage");
      f.setOutcome("pending");
      await f.run();
      const recorded = f.status(externalCircle);
      assert.ok(recorded);
      assert.ok(typeof recorded.description === "string");
      assert.ok(recorded.description.endsWith(":bs"));
      assert.equal(recorded.state, "pending");
      f.setOutcome("success");
      const original = f.api.circle;
      const jobRequests: string[] = [];
      f.api.circle = async (path, body) => {
        if (!path.startsWith("v3/jobs?")) return original(path, body);
        jobRequests.push(path);
        if (jobRequests.length > 1) {
          if (unavailable === "rate-limited") throw new ProviderHttpError(429);
          if (unavailable === "timeout") throw new DOMException("timeout", "TimeoutError");
          return { data: null };
        }
        const response = object(await original(path, body));
        const jobs = array(response.data);
        assert.equal(jobs.length, 1);
        const job = object(jobs[0]);
        const attributes = object(job.attributes);
        assert.equal(attributes.name, "browser-checks");
        return {
          ...response,
          data: [{ ...job, attributes: { ...attributes, outcome: "failed" } }],
        };
      };
      await f.run("status");
      assert.equal(f.status(externalCircle)?.state, "failure");
      assert.equal(f.status(externalCircle)?.description, recorded.description);
      assert.equal(jobRequests.length, 1);
      assert.equal(f.status(externalSemaphore)?.state, "success");
      assert.equal(f.launches.length, 2);
    },
  );
}

await test("CircleCI v3 terminal evidence cannot be replaced by missing identities or failed jobs", async () => {
  const f = fixture();
  const run = decodeRun("circle3:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  let mode = "missing";
  f.api.circle = async (path, body) => {
    const response = object(await original(path, body));
    if (
      path.startsWith("v3/runs/") &&
      !["bad-job", "missing-workflow", "missing-job"].includes(mode)
    ) {
      const item = object(response.data);
      const attributes = object(item.attributes);
      return {
        data: {
          ...item,
          references: undefined,
          attributes: mode === "error" ? { ...attributes, errors: [{}] } : attributes,
        },
      };
    }
    if (path.startsWith("v3/workflows?") && mode === "missing-workflow")
      return {
        ...response,
        data: array(response.data).map((raw) => ({ ...object(raw), references: {} })),
      };
    if (path.startsWith("v3/jobs?") && (mode === "bad-job" || mode === "missing-job"))
      return {
        ...response,
        data: array(response.data).map((raw) => {
          const item = object(raw);
          return mode === "bad-job"
            ? { ...item, attributes: { ...object(item.attributes), outcome: "failed" } }
            : { ...item, references: {} };
        }),
      };
    return response;
  };
  f.setOutcome("pending");
  assert.equal(await circleState(f.api, run, merge), "pending");
  mode = "error";
  assert.equal(await circleState(f.api, run, merge), "failure");
  mode = "missing";
  f.setOutcome("failure");
  assert.equal(await circleState(f.api, run, merge), "failure");
  f.setOutcome("success");
  assert.equal(await circleState(f.api, run, merge), "failure");
  for (const next of ["missing-workflow", "missing-job", "bad-job"]) {
    mode = next;
    assert.equal(await circleState(f.api, run, merge), "failure", mode);
  }
  f.api.circle = original;
  assert.equal(await circleState(f.api, run, merge), "success");
});

await test("CircleCI terminal failure takes priority over delayed identity; success requires all evidence", async () => {
  const f = fixture();
  const run = decodeRun("circle:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  let errors: unknown[] = [{}];
  f.api.circle = async (path, body) => {
    const response = await original(path, body);
    if (path !== "pipeline/" + circleId) return response;
    return { ...object(response), vcs: undefined, errors };
  };
  assert.equal(await circleState(f.api, run, merge), "failure");
  errors = [];
  f.setOutcome("success");
  assert.equal(await circleState(f.api, run, merge), "failure");
  f.setOutcome("pending");
  assert.equal(await circleState(f.api, run, merge), "pending");
  f.api.circle = original;
  f.setOutcome("success");
  assert.equal(await circleState(f.api, run, merge), "success");
});

await test("HTTP boundary distinguishes rejection, malformed JSON, transport and invalid launch IDs", async () => {
  let status = 403;
  let body = "private response";
  const server = createServer((_req, res) => {
    res.writeHead(status);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const url = "http://127.0.0.1:" + address.port;
  const f = fixture();
  const candidate: Candidate = { number: 1, base, head, merge, trusted: true, release: false };
  try {
    await assert.rejects(request(url, {}, {}), (error) => failureClass(error) === "authorization");
    status = 400;
    await assert.rejects(
      request(url, {}, {}),
      (error) => failureClass(error) === "request-rejected",
    );
    status = 200;
    await assert.rejects(request(url, {}, {}), (error) => failureClass(error) === "invalid-json");
    body = JSON.stringify({ id: "invalid", workflow_id: workflowId });
    f.api.circle = () => request(url, {}, {});
    await assert.rejects(
      prepareCircle(f.api, candidate, ["e2e"])(),
      (error) => failureClass(error) === "schema-mismatch",
    );
    f.api.semaphore = (path) => (path === "yaml" ? Promise.resolve({}) : request(url, {}, {}));
    const launch = await prepareSemaphore(f.api, project, {
      candidateSha: merge,
      checks: ["coverage"],
      candidate,
    });
    await assert.rejects(launch(), (error) => failureClass(error) === "schema-mismatch");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  await assert.rejects(request(url, {}, {}), (error) => failureClass(error) === "transport");
});

await test("provider HTTP clients send versioned paths and required authentication headers", async () => {
  const calls: { url: string; method: string; headers: Headers; body: unknown }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      calls.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      });
      return new Response(JSON.stringify({}), { status: 200 });
    },
    { preconnect: originalFetch.preconnect },
  );
  try {
    const api = createApi(
      {
        GITHUB_REPOSITORY: "example/project",
        GITHUB_SERVER_URL: "https://github.com",
        GITHUB_RUN_ID: "1",
        EXTERNAL_CIRCLE_TOKEN: "circle-test",
        EXTERNAL_CIRCLE_PROJECT: project,
        EXTERNAL_CIRCLE_PIPELINE: circleDefinition,
        EXTERNAL_SEMAPHORE_TOKEN: "sem-test",
        EXTERNAL_SEMAPHORE_ORG: "example",
      },
      process.cwd(),
    );
    await api.circle("v3/runs?filter[project_id]=" + project, { data: {} });
    await api.semaphore("plumber-workflows", { project_id: project });
    await api.semaphore("pipelines/" + pipelineId);
    assert.equal(calls[0].url, "https://circleci.com/api/v3/runs?filter[project_id]=" + project);
    assert.equal(calls[0].headers.get("authorization"), "Bearer circle-test");
    assert.equal(calls[0].method, "POST");
    assert.deepEqual(calls[0].body, { data: {} });
    assert.equal(calls[1].url, "https://example.semaphoreci.com/api/v1alpha/plumber-workflows");
    assert.equal(calls[1].method, "POST");
    assert.deepEqual(calls[1].body, { project_id: project });
    assert.equal(
      calls[2].url,
      "https://example.semaphoreci.com/api/v1alpha/pipelines/" + pipelineId,
    );
    assert.equal(calls[2].method, "GET");
    assert.equal(calls[2].body, undefined);
    for (const call of calls.slice(1)) {
      assert.equal(call.headers.get("authorization"), "Token sem-test");
      assert.equal(call.headers.get("user-agent"), "SemaphoreCI v2.0 Client");
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

await test("CircleCI v3 requires a full repository-bound SHA for abbreviated revisions", async () => {
  const cases = [
    {
      revision: merge.slice(0, 12),
      url: "https://github.com/example/project/commit/" + merge,
      expected: "success",
      pending: "pending",
    },
    {
      revision: merge,
      url: undefined,
      expected: "success",
      pending: "pending",
    },
    {
      revision: merge.slice(0, 12),
      url: undefined,
      expected: "failure",
      pending: "pending",
    },
    {
      revision: head.slice(0, 12),
      url: undefined,
      expected: "failure",
      pending: "failure",
    },
    {
      revision: merge.slice(0, 12),
      url: "https://github.com/example/project/commit/" + merge.slice(0, 12),
      expected: "failure",
      pending: "failure",
    },
    {
      revision: merge.slice(0, 12),
      url: "https://github.com/example/project/commit/" + merge.slice(0, 12) + head.slice(12),
      expected: "failure",
      pending: "failure",
    },
    {
      revision: head.slice(0, 12),
      url: "https://github.com/example/project/commit/" + merge,
      expected: "failure",
      pending: "failure",
    },
    {
      revision: merge.slice(0, 12),
      url: "https://github.com/other/project/commit/" + merge,
      expected: "failure",
      pending: "failure",
    },
    {
      revision: merge,
      url: "https://github.com/example/project/commit/" + head,
      expected: "failure",
      pending: "failure",
    },
    {
      revision: merge.slice(0, 12),
      url: "https://github.com/example/project/commit/" + merge + "?x=1",
      expected: "failure",
      pending: "failure",
    },
  ] as const;
  for (const { revision, url, expected, pending } of cases) {
    const f = fixture();
    const run = decodeRun("circle3:" + circleId + ":b");
    assert.ok(run?.provider === "circleci");
    const original = f.api.circle;
    f.api.circle = async (path, body) => {
      const response = object(await original(path, body));
      if (!path.startsWith("v3/runs/")) return response;
      const item = object(response.data);
      return {
        ...response,
        data: {
          ...item,
          references: {
            ...object(item.references),
            event: { attributes: { vcs: { revision, commit: { url } } } },
          },
        },
      };
    };
    assert.equal(await circleState(f.api, run, merge), expected, JSON.stringify({ revision, url }));
    f.setOutcome("pending");
    assert.equal(await circleState(f.api, run, merge), pending, JSON.stringify({ revision, url }));
  }
});

await test("CircleCI v3 requires complete workflow pagination and linked terminal job evidence", async () => {
  const f = fixture();
  const run = decodeRun("circle3:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  let pages = 0;
  f.api.circle = async (path, body) => {
    if (path === "v3/workflows?filter[run_id]=" + circleId + "&page[limit]=20") {
      pages++;
      return { data: [], page: { next: "opaque&cursor" } };
    }
    if (path.endsWith("&page[cursor]=opaque%26cursor")) {
      pages++;
      return original("v3/workflows?filter[run_id]=" + circleId + "&page[limit]=20", body);
    }
    return original(path, body);
  };
  assert.equal(await circleState(f.api, run, merge), "success");
  assert.equal(pages, 2);
  f.setProviderSha(head);
  assert.equal(await circleState(f.api, run, merge), "failure");
});

await test("CircleCI v3 reads unpaginated jobs after an explicit workflow page terminator", async () => {
  const f = fixture();
  const run = decodeRun("circle3:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  f.api.circle = async (path, body) => {
    const response = await original(path, body);
    if (path.startsWith("v3/workflows?")) {
      assert.equal(new URLSearchParams(path.split("?")[1]).get("page[limit]"), "20");
    }
    if (path.startsWith("v3/jobs?")) {
      assert.equal(new URLSearchParams(path.split("?")[1]).has("page[limit]"), false);
      return { data: object(response).data };
    }
    return response;
  };
  assert.equal(await circleState(f.api, run, merge), "success");
});

await test("CircleCI v3 rejects malformed or ambiguous workflow pagination for success and cancellation", async () => {
  const f = fixture();
  const run = decodeRun("circle3:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  for (const page of [undefined, null, {}, false, { next: "" }, { next: 1 }]) {
    f.api.circle = async (path, body) => {
      const response = await original(path, body);
      if (path.startsWith("v3/workflows?")) {
        const data = object(response).data;
        return page === undefined
          ? { data: Array.from({ length: 20 }, () => array(data)[0]) }
          : { data, page };
      }
      return response;
    };
    await assert.rejects(
      circleState(f.api, run, merge),
      (error) => failureClass(error) === "schema-mismatch",
    );
    f.setOutcome("pending");
    await assert.rejects(
      cancelCircleV3(f.api, run),
      (error) => failureClass(error) === "schema-mismatch",
    );
    assert.equal(f.cancellations.length, 0);
    f.setOutcome("success");
  }
});

await test("CircleCI v3 reconciles observed page-less workflow outcomes with complete run and job evidence", async () => {
  const f = fixture();
  f.setSelection("e2e", "storybook");
  f.setOutcome("pending");
  await f.run();
  const recorded = f.status(externalCircle);
  assert.ok(recorded);
  assert.ok(typeof recorded.description === "string");
  const run = decodeRun(recorded.description);
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  let browserOutcome = "failed";
  f.api.circle = async (path, body) => {
    const response = await original(path, body);
    if (!path.startsWith("v3/workflows?")) return response;
    assert.equal(new URLSearchParams(path.split("?")[1]).get("page[limit]"), "20");
    // Anonymized fixture of the observed #219 response shape: data only,
    // two linked workflows with outcome rather than current_outcome.
    const data = array(object(response).data).map((raw) => {
      const item = object(raw);
      const attributes = object(item.attributes);
      return {
        ...item,
        attributes: {
          ...attributes,
          outcome:
            attributes.phase === "ended"
              ? attributes.name === "external-browser"
                ? browserOutcome
                : "succeeded"
              : null,
        },
      };
    });
    assert.equal(data.length, 2);
    return { data };
  };
  assert.equal(await circleState(f.api, run, merge), "pending");
  await cancelCircleV3(f.api, run);
  assert.equal(f.cancellations.length, 2);
  f.setOutcome("success");
  assert.equal(await circleState(f.api, run, merge), "failure");
  browserOutcome = "succeeded";
  assert.equal(await circleState(f.api, run, merge), "success");
  f.setProviderSha(head);
  assert.equal(await circleState(f.api, run, merge), "failure");
  f.setProviderSha(merge);
  await f.run("status");
  assert.equal(f.status(externalCircle)?.state, "success");
});

await test("CircleCI v3 requires consistent known terminal workflow outcomes", async () => {
  const cases = [
    { attributes: { outcome: "succeeded" }, expected: "success" },
    { attributes: { current_outcome: "succeeded" }, expected: "success" },
    { attributes: { outcome: null, current_outcome: "succeeded" }, expected: "success" },
    { attributes: { outcome: "succeeded", current_outcome: null }, expected: "success" },
    {
      attributes: { outcome: "succeeded", current_outcome: "succeeded" },
      expected: "success",
    },
    { attributes: { outcome: "failed", current_outcome: "succeeded" }, expected: "failure" },
    { attributes: { outcome: "succeeded", current_outcome: "failed" }, expected: "failure" },
    { attributes: { outcome: "succeeded", current_outcome: "unknown" }, expected: "failure" },
    { attributes: { outcome: "unknown", current_outcome: "succeeded" }, expected: "failure" },
    { attributes: { outcome: "failed" }, expected: "failure" },
    { attributes: {}, expected: "failure" },
  ] as const;
  for (const { attributes, expected } of cases) {
    const f = fixture();
    const run = decodeRun("circle3:" + circleId + ":b");
    assert.ok(run?.provider === "circleci");
    const original = f.api.circle;
    f.api.circle = async (path, body) => {
      const response = await original(path, body);
      if (!path.startsWith("v3/workflows?")) return response;
      return {
        data: array(object(response).data).map((raw) => {
          const item = object(raw);
          return {
            ...item,
            attributes: { name: object(item.attributes).name, phase: "ended", ...attributes },
          };
        }),
      };
    };
    assert.equal(await circleState(f.api, run, merge), expected, JSON.stringify(attributes));
  }
});

await test("CircleCI v3 rejects an unexpected job continuation cursor", async () => {
  const f = fixture();
  const run = decodeRun("circle3:" + circleId + ":b");
  assert.ok(run?.provider === "circleci");
  const original = f.api.circle;
  f.api.circle = async (path, body) => {
    const response = await original(path, body);
    if (path.startsWith("v3/jobs?"))
      return { data: object(response).data, page: { next: "unexpected" } };
    return response;
  };
  await assert.rejects(
    circleState(f.api, run, merge),
    (error) => failureClass(error) === "schema-mismatch",
  );
});

await test("Semaphore requires its workflow ID, pipeline ID and YAML directory", async () => {
  for (const [field, wrong] of [
    ["wf_id", circleId],
    ["ppl_id", circleId],
    ["working_directory", "other"],
  ] as const) {
    const f = fixture();
    const run = decodeRun("semaphore:" + workflowId + ":" + pipelineId);
    assert.ok(run?.provider === "semaphore");
    const original = f.api.semaphore;
    let value: unknown = undefined;
    f.api.semaphore = async (path, body) => {
      const response = await original(path, body);
      if (field === "wf_id" && path === "plumber-workflows/" + workflowId)
        return { workflow: { ...object(object(response).workflow), [field]: value } };
      if (field !== "wf_id" && path === "pipelines/" + pipelineId)
        return { pipeline: { ...object(object(response).pipeline), [field]: value } };
      return response;
    };
    f.setOutcome("pending");
    assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "pending");
    f.setOutcome("success");
    assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "failure");
    value = wrong;
    f.setOutcome("pending");
    assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "failure");
  }
});

await test("Semaphore missing identity remains pending only until completion; conflicting SHA fails", async () => {
  const f = fixture();
  const run = decodeRun("semaphore:" + workflowId + ":" + pipelineId);
  assert.ok(run?.provider === "semaphore");
  const original = f.api.semaphore;
  f.api.semaphore = async (path, body) => {
    const response = await original(path, body);
    if (!path.startsWith("pipelines/") || path.includes("?")) return response;
    const pipeline = object(object(response).pipeline);
    return { pipeline: { ...pipeline, commit_sha: undefined } };
  };
  f.setOutcome("pending");
  assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "pending");
  f.setOutcome("success");
  assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "failure");
  f.api.semaphore = original;
  f.setOutcome("pending");
  f.setProviderSha(head);
  assert.equal(await semaphoreState(f.api, project, run, { expected: merge }), "failure");
});

await test("superseded candidate is cancelled using durable IDs and current PR state", async () => {
  const f = fixture();
  f.setOutcome("pending");
  await f.run();
  f.setClosed();
  await f.run(
    "workflow_run",
    {
      workflow_run: {
        path: ".github/workflows/external-ci-lifecycle.yml",
        event: "pull_request_target",
        conclusion: "success",
      },
    },
    "lifecycle:1:" + head,
  );
  assert.equal(f.status(externalCircle)?.state, "failure");
  assert.equal(f.status(externalSemaphore)?.state, "failure");
  assert.equal(f.cancellations.length, 2);
});

await test("weekly late notification recovers only provider completion inside its original deadline", async () => {
  for (const completion of [epoch + 2400, epoch + 7200, epoch + 7201]) {
    const f = fixture();
    f.setWeekly(epoch, completion);
    f.setStatus(merge, weeklyContext, {
      state: "pending",
      description: "semaphore:" + workflowId + ":" + pipelineId,
      creator: "github-actions[bot]",
      created: epoch,
    });
    f.setClock(epoch + 86400);
    if (completion > epoch + 7200) await assert.rejects(f.run("status", {}, "weekly:" + merge));
    else await f.run("status", {}, "weekly:" + merge);
    assert.equal(f.status(weeklyContext)?.state, completion > epoch + 7200 ? "failure" : "success");
  }
});

await test("weekly rerun does not launch again, but a different scheduled run may verify unchanged main", async () => {
  const f = fixture();
  f.setWeekly(epoch - 600, epoch);
  await f.run("schedule", {}, "weekly");
  assert.equal(f.status(weeklyContext)?.state, "success");
  await f.run("schedule", {}, "weekly");
  assert.equal(f.launches.length, 1);
  f.api.targetUrl = "https://github.com/example/project/actions/runs/2";
  await f.run("schedule", {}, "weekly");
  assert.equal(f.launches.length, 2);
});

await test("cached providers cannot authorize a native skip, neutral, cancellation or pending rerun", async () => {
  const f = fixture();
  await f.run();
  const external = f.status(externalCircle);
  await f.run("workflow_dispatch", { inputs: { verify_only: "true" } });
  for (const conclusion of ["skipped", "neutral", "cancelled"]) {
    f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 2 }));
    f.setJobConclusion(conclusion);
    await assert.rejects(f.run("workflow_dispatch", { inputs: { verify_only: "true" } }));
    await assert.rejects(f.run());
    assert.equal(f.status(externalNative)?.state, "failure");
    assert.deepEqual(f.status(externalCircle), external);
  }
  const running = f.makeRun({
    profile: "external",
    id: 10,
    attempt: 3,
    conclusion: "success",
    updated: epoch,
    runStatus: "in_progress",
  });
  f.setRuns(running);
  await f.run("workflow_run", { workflow_run: running });
  assert.equal(f.status(externalNative)?.state, "pending");
  await assert.rejects(f.run("workflow_dispatch", { inputs: { verify_only: "true" } }));
  assert.equal(f.launches.length, 2);
});

await test("release native skip is not a release success even with cached provider evidence", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  await f.run();
  const release = f.status(context("release", "circleci"));
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20, attempt: 2 }));
  f.setJobConclusion("skipped");
  await assert.rejects(f.run());
  assert.equal(f.status("veylo/candidate-v1-release-native")?.state, "failure");
  assert.deepEqual(f.status(context("release", "circleci")), release);
  await assert.rejects(f.run("workflow_dispatch", { inputs: { verify_only: "true" } }));
});

await test("PR and release provider records use independent pipeline IDs and reconcile each profile", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  f.setOutcome("pending");
  await f.run();
  assert.equal(f.launches.length, 4);
  for (const provider of ["circleci", "semaphore"] as const) {
    const pr = f.status(context("external", provider));
    const release = f.status(context("release", provider));
    assert.equal(pr?.state, "pending");
    assert.equal(release?.state, "pending");
    assert.notEqual(pr.description, release.description);
  }
  f.setOutcome("success");
  await f.run("status");
  for (const profile of ["external", "release"] as const) {
    for (const provider of ["circleci", "semaphore"] as const)
      assert.equal(f.status(context(profile, provider))?.state, "success");
  }
  assert.equal(f.launches.length, 4);
});

await test("publication verification explicitly requires the release label and all release evidence", async () => {
  const f = fixture();
  await f.run();
  const inputs = { verify_only: true, verify_release: true };
  await assert.rejects(f.run("workflow_dispatch", { inputs }));
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  await f.run();
  await f.run("workflow_dispatch", { inputs });
  f.setRelease(false);
  await assert.rejects(f.run("workflow_dispatch", { inputs }));
});

await test("missing or duplicate jobs in a partial rerun cannot satisfy a cached native success", async () => {
  const f = fixture();
  await f.run();
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 2 }));
  f.setJobsMissing(true);
  await assert.rejects(f.run());
  assert.equal(f.status(externalNative)?.state, "failure");
  f.setJobsMissing(false);
  f.setJobsDuplicate(true);
  await assert.rejects(f.run());
  assert.equal(f.status(externalNative)?.state, "failure");
  assert.equal(f.launches.length, 2);
  f.setClosed();
  await assert.rejects(f.run("workflow_dispatch", { inputs: { verify_only: true } }));
});

await test("a failed release provider cannot overwrite an independently successful PR provider", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  f.setOutcome("pending");
  await f.run();
  const releaseCircle = decodeRun(String(f.status(context("release", "circleci"))?.description));
  const releaseSemaphore = decodeRun(
    String(f.status(context("release", "semaphore"))?.description),
  );
  assert.ok(releaseCircle?.provider === "circleci" && releaseSemaphore?.provider === "semaphore");
  f.setOutcome("success");
  f.setCircleOutcome(releaseCircle.id, "failure");
  f.setSemaphoreOutcome(releaseSemaphore.pipeline, "failure");
  await f.run("status");
  for (const provider of ["circleci", "semaphore"] as const) {
    assert.equal(f.status(context("external", provider))?.state, "success");
    assert.equal(f.status(context("release", provider))?.state, "failure");
  }
  assert.equal(f.launches.length, 4);
});

for (const provider of ["circleci", "semaphore"] as const) {
  await test(
    provider + ": deadline crossed during intent save prevents execution POST",
    async () => {
      const f = fixture();
      f.setSelection(provider === "circleci" ? "e2e" : "coverage");
      f.setClock(epoch + 7199);
      f.onIntent((actual) => {
        if (actual === provider) f.setClock(epoch + 7201);
      });
      await assert.rejects(f.run());
      assert.equal(f.launches.length, 0);
      assert.equal(f.status(context("external", provider))?.state, "failure");
      assert.equal(
        f.status(context("external", provider))?.description,
        "Timed out: Awaiting dispatch",
      );
      await assert.rejects(f.run());
      assert.equal(f.launches.length, 0);
    },
  );

  for (const dimension of ["head", "base", "closed", "trust"] as const) {
    await test(
      provider + ": " + dimension + " changed during intent save prevents old candidate POST",
      async () => {
        const f = fixture();
        f.setSelection(provider === "circleci" ? "e2e" : "coverage");
        f.onIntent((actual) => {
          if (actual !== provider) return;
          if (dimension === "head") f.setCandidate("d".repeat(40), base, "e".repeat(40));
          else if (dimension === "base") f.setCandidate("d".repeat(40), "f".repeat(40), head);
          else if (dimension === "closed") f.setClosed();
          else f.setTrusted(false);
        });
        await assert.rejects(f.run());
        assert.equal(f.launches.length, 0);
        assert.equal(
          f.status(context("external", provider), merge)?.description,
          "Candidate changed before dispatch",
        );
      },
    );
  }

  await test(
    provider + ": deadline crossed while fetching final candidate prevents POST",
    async () => {
      const f = fixture();
      f.setSelection(provider === "circleci" ? "e2e" : "coverage");
      f.setClock(epoch + 7199);
      f.onIntent((actual) => {
        if (actual === provider) f.onPull(() => f.setClock(epoch + 7201));
      });
      await assert.rejects(f.run());
      assert.equal(f.launches.length, 0);
      assert.equal(
        f.status(context("external", provider))?.description,
        "Timed out: Awaiting dispatch",
      );
    },
  );

  await test(
    provider + ": known-unsent final API error restores original intent deadline",
    async () => {
      const f = fixture();
      f.setSelection(provider === "circleci" ? "e2e" : "coverage");
      f.onIntent((actual) => {
        if (actual === provider)
          f.onPull(() => {
            throw new Error("PR API unavailable");
          });
      });
      await assert.rejects(f.run());
      assert.equal(f.launches.length, 0);
      assert.equal(
        f.status(context("external", provider))?.description,
        "Awaiting dispatch " + (epoch + 7200),
      );
      f.onPull();
      f.onIntent();
      await f.run();
      assert.equal(f.launches.length, 1);
      assert.equal(f.status(context("external", provider))?.state, "success");
    },
  );

  await test(
    provider + ": final intent save completed on deadline still permits launch",
    async () => {
      const f = fixture();
      f.setSelection(provider === "circleci" ? "e2e" : "coverage");
      f.setClock(epoch + 7199);
      f.onIntent((actual) => {
        if (actual === provider) f.setClock(epoch + 7200);
      });
      await f.run();
      assert.equal(f.launches.length, 1);
      assert.equal(f.status(context("external", provider))?.state, "success");
    },
  );
}

await test("Semaphore YAML validation crossed deadline: no intent or execution POST; Circle success remains", async () => {
  const f = fixture();
  f.setClock(epoch + 7199);
  f.onYaml(() => f.setClock(epoch + 7201));
  await assert.rejects(f.run());
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["circleci"],
  );
  assert.equal(f.status(externalSemaphore)?.description, "Timed out: Awaiting dispatch");
  assert.equal(f.status(externalCircle)?.state, "success");
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 1);
});

for (const dimension of ["head", "base"] as const) {
  await test(
    "Semaphore YAML validation changed " + dimension + ": old candidate never launches",
    async () => {
      const f = fixture();
      f.setSelection("coverage");
      f.onYaml(() => {
        if (dimension === "head") f.setCandidate("d".repeat(40), base, "e".repeat(40));
        else f.setCandidate("d".repeat(40), "f".repeat(40), head);
      });
      await assert.rejects(f.run());
      assert.equal(f.launches.length, 0);
      assert.equal(
        f.status(externalSemaphore, merge)?.description,
        "Candidate changed before dispatch",
      );
    },
  );
}

await test("Semaphore YAML validation failure is known-unsent; only missing provider recovers", async () => {
  const f = fixture();
  f.setYamlFailure(true);
  await assert.rejects(f.run());
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["circleci"],
  );
  assert.equal(f.status(externalCircle)?.state, "success");
  assert.equal(f.status(externalSemaphore)?.description, "Awaiting dispatch " + (epoch + 7200));
  f.setYamlFailure(false);
  await f.run();
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["circleci", "semaphore"],
  );
  assert.equal(f.status(externalSemaphore)?.state, "success");
});

await test("native rerun during YAML validation defers execution without losing original deadline", async () => {
  const f = fixture();
  f.setSelection("coverage");
  f.onYaml(() =>
    f.setRuns(
      f.makeRun({
        profile: "external",
        id: 10,
        attempt: 2,
        conclusion: "success",
        updated: epoch,
        runStatus: "in_progress",
      }),
    ),
  );
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalSemaphore)?.description, "Awaiting dispatch " + (epoch + 7200));
  f.onYaml();
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 2 }));
  await f.run();
  assert.equal(f.launches.length, 1);
});

await test("native rerun during intent save defers execution without losing original deadline", async () => {
  const f = fixture();
  f.setSelection("e2e");
  f.onIntent(() =>
    f.setRuns(
      f.makeRun({
        profile: "external",
        id: 10,
        attempt: 2,
        conclusion: "success",
        updated: epoch,
        runStatus: "in_progress",
      }),
    ),
  );
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 0);
  assert.equal(f.status(externalCircle)?.description, "Awaiting dispatch " + (epoch + 7200));
  f.onIntent();
  f.setRuns(f.makeRun({ profile: "external", id: 10, attempt: 2 }));
  await f.run();
  assert.equal(f.launches.length, 1);
});

await test("lost intent response is known-unsent and can recover without extending its deadline", async () => {
  const f = fixture();
  f.setLoseIntentResponse(true);
  await assert.rejects(f.run());
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["semaphore"],
  );
  assert.equal(f.status(externalCircle)?.description, "Awaiting dispatch " + (epoch + 7200));
  f.setLoseIntentResponse(false);
  await f.run();
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["semaphore", "circleci"],
  );
  assert.equal(f.status(externalCircle)?.state, "success");
});

await test("failed restoration after lost intent response remains fail-closed", async () => {
  const f = fixture();
  f.setLoseIntentResponse(true);
  f.setFailUnsentRestore(true);
  await assert.rejects(f.run());
  assert.deepEqual(
    f.launches.map((entry) => entry.provider),
    ["semaphore"],
  );
  assert.equal(f.status(externalCircle)?.state, "failure");
  assert.match(String(f.status(externalCircle)?.description), /Dispatch outcome unknown/);
  f.setLoseIntentResponse(false);
  f.setFailUnsentRestore(false);
  await assert.rejects(f.run());
  assert.equal(f.launches.length, 1);
});

for (const provider of ["circleci", "semaphore"] as const) {
  for (const initiallyLabeled of [false, true]) {
    await test(
      provider +
        ": ordinary PR launch is independent of " +
        (initiallyLabeled ? "removing" : "adding") +
        " release label during intent save",
      async () => {
        const f = fixture();
        f.setRelease(initiallyLabeled);
        f.setSelection(provider === "circleci" ? "e2e" : "coverage");
        const native = f.makeRun();
        f.setRuns(native);
        f.onIntent((actual) => {
          if (actual === provider) f.setRelease(!initiallyLabeled);
        });
        await f.run("workflow_run", { workflow_run: native });
        assert.deepEqual(
          f.launches.map((entry) => entry.provider),
          [provider],
        );
        const result = f.status(context("external", provider));
        assert.equal(result?.state, "success");
        assert.equal(f.status(externalNative)?.state, "success");
        f.onIntent();
        await f.run("workflow_run", { workflow_run: native });
        assert.deepEqual(f.status(context("external", provider)), result);
        assert.equal(f.launches.length, 1);
      },
    );
  }
  await test(
    provider + ": release label removed during intent save defers only release launch",
    async () => {
      const f = fixture();
      const pr = f.makeRun();
      f.setRuns(pr);
      await f.run("workflow_run", { workflow_run: pr });
      const prCircle = f.status(externalCircle);
      const prSemaphore = f.status(externalSemaphore);
      f.setRelease(true);
      const release = f.makeRun({ profile: "release", id: 20 });
      f.setRuns(pr, release);
      f.onIntent((actual) => {
        if (actual === provider) f.setRelease(false);
      });
      await assert.rejects(f.run("workflow_run", { workflow_run: release }));
      assert.equal(f.launches.length, provider === "circleci" ? 2 : 3);
      assert.equal(f.status(context("release", provider))?.state, "pending");
      assert.equal(
        f.status(context("release", provider))?.description,
        "Awaiting dispatch " + (epoch + 7200),
      );
      assert.deepEqual(f.status(externalCircle), prCircle);
      assert.deepEqual(f.status(externalSemaphore), prSemaphore);
      await assert.rejects(
        f.run("workflow_dispatch", { inputs: { verify_only: true, verify_release: true } }),
      );
      f.onIntent();
      await f.run("workflow_run", { workflow_run: release });
      assert.equal(f.launches.length, provider === "circleci" ? 2 : 3);
      f.setRelease(true);
      const nextRelease = f.makeRun({ profile: "release", id: 21 });
      f.setRuns(pr, nextRelease);
      await f.run("workflow_run", { workflow_run: nextRelease });
      assert.equal(f.launches.length, 4);
      assert.deepEqual(f.status(externalCircle), prCircle);
      assert.deepEqual(f.status(externalSemaphore), prSemaphore);
      for (const item of ["circleci", "semaphore"] as const) {
        assert.equal(f.status(context("release", item))?.state, "success");
      }
      await f.run("workflow_dispatch", { inputs: { verify_only: true, verify_release: true } });
    },
  );
}

for (const initiallyLabeled of [false, true]) {
  await test("ordinary Semaphore launch is independent of release label change during YAML validation", async () => {
    const f = fixture();
    f.setRelease(initiallyLabeled);
    f.setSelection("coverage");
    const native = f.makeRun();
    f.setRuns(native);
    f.onYaml(() => f.setRelease(!initiallyLabeled));
    await f.run("workflow_run", { workflow_run: native });
    assert.equal(f.launches.length, 1);
    assert.equal(f.status(externalSemaphore)?.state, "success");
  });
}

await test("release label removed during YAML validation blocks only release Semaphore execution", async () => {
  const f = fixture();
  f.setRelease(true);
  const pr = f.makeRun();
  const release = f.makeRun({ profile: "release", id: 20 });
  f.setRuns(pr, release);
  await f.run("workflow_run", { workflow_run: pr });
  const normal = f.status(externalSemaphore);
  f.onYaml(() => f.setRelease(false));
  await assert.rejects(f.run("workflow_run", { workflow_run: release }));
  assert.equal(f.launches.length, 3);
  assert.equal(
    f.status(context("release", "semaphore"))?.description,
    "Awaiting dispatch " + (epoch + 7200),
  );
  assert.deepEqual(f.status(externalSemaphore), normal);
});

await test("publication verification rechecks release eligibility after reading all evidence", async () => {
  const f = fixture();
  f.setRelease(true);
  f.setRuns(f.makeRun(), f.makeRun({ profile: "release", id: 20 }));
  await f.run();
  let reads = 0;
  f.onPull(() => {
    if (++reads === 2) f.setRelease(false);
  });
  await assert.rejects(
    f.run("workflow_dispatch", { inputs: { verify_only: true, verify_release: true } }),
  );
  f.onPull();
  assert.equal(f.status(context("release", "circleci"))?.state, "success");
  await f.run("workflow_dispatch", { inputs: { verify_only: true } });
  assert.equal(f.launches.length, 4);
});
