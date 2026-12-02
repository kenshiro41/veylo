import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  array, cancel, circleState, context, createApi, decodeRun, encodeRun, integer, keys, latest, object,
  profiles, providers, publish, requireCondition, semaphoreState, sha, string, timeout, timestamp,
  triggerCircle, triggerSemaphore, weeklyContext,
} from "./external-ci-api.ts";
import type { Api, Candidate, JsonObject, Profile, Provider, ProviderRun, Status, Verification } from "./external-ci-api.ts";

const noChecks = "No applicable checks";
const unknownDispatch = "Dispatch outcome unknown; verify provider before retry";
const expired = "Timed out: Awaiting dispatch";
const workflows = { external: "pr-tests.yml", release: "release-candidate.yml" } as const;

type DispatchRecord =
  | { kind: "missing" }
  | { kind: "awaiting"; deadline: number }
  | { kind: "dispatching" }
  | { kind: "recorded"; run: ProviderRun }
  | { kind: "skipped" }
  | { kind: "failed" }
  | { kind: "invalid" };

function decodeStatus(status: Status | undefined, provider: Provider): DispatchRecord {
  if (!status) return { kind: "missing" };
  if (status.state === "failure" || status.state === "error") return { kind: "failed" };
  if (status.state === "success" && status.description === noChecks) return { kind: "skipped" };
  const run = decodeRun(status.description);
  if (run?.provider === provider) return { kind: "recorded", run };
  if (status.state === "pending") {
    const awaiting = /^Awaiting dispatch (\d+)$/.exec(status.description);
    if (awaiting && Number.isSafeInteger(Number(awaiting[1]))) return { kind: "awaiting", deadline: Number(awaiting[1]) };
    if (status.description === "Dispatching") return { kind: "dispatching" };
  }
  return { kind: "invalid" };
}

type Run = { id: number; sequence: number; attempt: number; profile: Profile; head: string; title: string; status: string; conclusion: unknown; updatedAt: number; pulls: unknown[] };

function runInfo(input: unknown): Run {
  const run = object(input);
  const profile = run.path === ".github/workflows/pr-tests.yml" ? "external" : run.path === ".github/workflows/release-candidate.yml" ? "release" : undefined;
  requireCondition(profile && run.event === "pull_request", "Unexpected workflow");
  return { id: integer(run.id), sequence: integer(run.run_number), attempt: integer(run.run_attempt), profile, head: sha(run.head_sha), title: string(run.display_title), status: string(run.status), conclusion: run.conclusion, updatedAt: timestamp(run.updated_at), pulls: array(run.pull_requests) };
}

function matches(run: Run, candidate: Candidate): boolean {
  if (run.pulls.length !== 1 || (run.head !== candidate.head && run.head !== candidate.merge)) return false;
  const pull = object(run.pulls[0]);
  return pull.number === candidate.number && object(pull.head).sha === candidate.head && object(pull.base).sha === candidate.base;
}

function sameRun(a: Run, b: Run): boolean {
  return a.id === b.id && a.sequence === b.sequence && a.attempt === b.attempt && a.profile === b.profile;
}

function title(candidate: Candidate, profile: Profile): string {
  return (profile === "external" ? "PR tests" : "Release candidate checks") + " [" + candidate.merge + "]";
}

async function latestRun(api: Api, candidate: Candidate, profile: Profile): Promise<Run | undefined> {
  const pages = await api.pages("actions/workflows/" + workflows[profile] + "/runs?event=pull_request&head_sha=" + candidate.head + "&per_page=100");
  const runs = pages.flatMap((page) => array(object(page).workflow_runs)).map(runInfo)
    .filter((run) => run.profile === profile && matches(run, candidate));
  return runs.sort((a, b) => b.sequence - a.sequence || b.attempt - a.attempt)[0];
}

function tracker(number: number): string {
  return "veylo/external-candidate/" + number;
}

async function readCandidate(api: Api, number: number): Promise<Candidate | undefined> {
  const pull = object(await api.github("pulls/" + number));
  if (pull.state !== "open") return undefined;
  const head = object(pull.head);
  const base = object(pull.base);
  return {
    number, head: sha(head.sha), base: sha(base.sha), merge: sha(pull.merge_commit_sha),
    trusted: head.repo !== null && object(head.repo).full_name === api.repository && object(pull.user).login !== "dependabot[bot]",
    release: array(pull.labels).some((label) => object(label).name === "release-candidate"),
  };
}

async function current(api: Api, candidate: Candidate): Promise<void> {
  const actual = await readCandidate(api, candidate.number);
  requireCondition(actual && actual.head === candidate.head && actual.base === candidate.base && actual.merge === candidate.merge && actual.trusted === candidate.trusted, "Candidate changed");
}

async function independent(tasks: (() => Promise<void>)[]): Promise<void> {
  let failed = false;
  for (const task of tasks) {
    try {
      await task();
    } catch {
      failed = true;
      console.error("::warning::External CI operation failed; inspect durable status before retrying");
    }
  }
  requireCondition(!failed, "External CI operations failed");
}

async function bestEffortCancel(api: Api, status: Status): Promise<void> {
  try {
    await cancel(api, status);
  } catch {
    console.warn("::warning::Provider cancellation failed");
  }
}

async function cancelCandidate(api: Api, previous: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(previous)) return;
  await independent(profiles.flatMap((profile) => providers.map((provider) => async () => {
    const name = context(profile, provider);
    const status = await latest(api, previous, name);
    if (status?.state !== "pending") return;
    await bestEffortCancel(api, status);
    await publish(api, previous, name, "failure", "Superseded candidate");
  })));
}

async function state(api: Api, project: string, status: Status, expected: string, weekly = false): Promise<Verification> {
  const run = decodeRun(status.description);
  const awaiting = /^Awaiting dispatch (\d+)$/.exec(status.description);
  const deadline = awaiting ? Number(awaiting[1]) : status.createdAt + timeout;
  requireCondition(Number.isSafeInteger(deadline) && deadline > 0, "Invalid dispatch deadline");
  // Weekly completion uses provider timestamps even when notification is late.
  if (weekly && status.description === "Dispatching weekly checks") {
    // A previous invocation may have submitted the non-idempotent POST.
    return "failure";
  }
  if (weekly && run?.provider === "semaphore") {
    try {
      const result = await semaphoreState(api, project, run, expected, deadline);
      if (result !== "pending") return result;
    } catch {
      console.warn("::warning::Weekly result unavailable");
    }
  }
  if (api.now() > deadline) {
    await bestEffortCancel(api, status);
    return "failure";
  }
  if (!weekly && run) {
    try {
      const result = run.provider === "circleci" ? await circleState(api, run, expected) : await semaphoreState(api, project, run, expected);
      if (api.now() > deadline) {
        await bestEffortCancel(api, status);
        return "failure";
      }
      return result;
    } catch {
      console.warn("::warning::Provider result unavailable");
    }
  }
  return "pending";
}

async function reconcile(api: Api, project: string, candidate: Candidate): Promise<void> {
  await independent(profiles.flatMap((profile) => providers.map((provider) => async () => {
    const name = context(profile, provider);
    const status = await latest(api, candidate.merge, name);
    if (status?.state !== "pending") return;
    const record = decodeStatus(status, provider);
    if (record.kind === "dispatching" || record.kind === "invalid") {
      await current(api, candidate);
      await publish(api, candidate.merge, name, "failure", record.kind === "dispatching" ? unknownDispatch : "Invalid dispatch record");
      return;
    }
    const result = await state(api, project, status, candidate.merge);
    if (result === "pending") return;
    await current(api, candidate);
    if ((await latest(api, candidate.merge, name))?.id !== status.id) return;
    requireCondition(result !== "success" || record.kind === "recorded", "Invalid success record");
    await publish(api, candidate.merge, name, result, record.kind === "awaiting" ? expired : status.description);
  })));
}

async function plan(api: Api, candidate: Candidate, profile: Profile, provider: Provider, initialDeadline: number): Promise<number | undefined> {
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  const record = decodeStatus(status, provider);
  switch (record.kind) {
    case "missing":
    case "awaiting": {
      const deadline = record.kind === "missing" ? initialDeadline : record.deadline;
      if (api.now() > deadline) {
        await current(api, candidate);
        await publish(api, candidate.merge, name, "failure", expired);
        throw new Error(expired);
      }
      if (record.kind === "missing") {
        await current(api, candidate);
        await publish(api, candidate.merge, name, "pending", "Awaiting dispatch " + deadline);
      }
      return deadline;
    }
    case "recorded":
    case "skipped":
      return undefined;
    case "failed":
      throw new Error("External check requires explicit retry");
    case "dispatching":
    case "invalid":
      await current(api, candidate);
      await publish(api, candidate.merge, name, "failure", record.kind === "dispatching" ? unknownDispatch : "Invalid dispatch record");
      throw new Error("Unsafe dispatch record");
  }
}

async function dispatch(api: Api, project: string, candidate: Candidate, profile: Profile, provider: Provider, deadline: number, selection: Set<string>): Promise<void> {
  const name = context(profile, provider);
  const requested = keys[provider].filter((key) => selection.has(key));
  await current(api, candidate);
  if (api.now() > deadline) {
    await publish(api, candidate.merge, name, "failure", expired);
    throw new Error(expired);
  }
  if (!requested.length) {
    await publish(api, candidate.merge, name, "success", noChecks);
    return;
  }
  if (!candidate.trusted) {
    await publish(api, candidate.merge, name, "failure", "External checks require trusted candidate");
    throw new Error("Untrusted candidate");
  }
  // Intent must be durable before the POST; the ID write is deliberately
  // outside the catch so a lost write never causes another provider POST.
  await publish(api, candidate.merge, name, "pending", "Dispatching");
  let run: ProviderRun;
  try {
    run = provider === "circleci" ? await triggerCircle(api, candidate, requested) : await triggerSemaphore(api, project, candidate.merge, requested, candidate);
  } catch {
    await publish(api, candidate.merge, name, "failure", unknownDispatch);
    throw new Error(unknownDispatch);
  }
  await publish(api, candidate.merge, name, "pending", encodeRun(run));
}

async function handleRun(api: Api, project: string, candidate: Candidate, eventRun: Run): Promise<void> {
  if (!matches(eventRun, candidate) || (eventRun.profile === "release" && !candidate.release)) return;
  const live = runInfo(await api.github("actions/runs/" + eventRun.id));
  if (!sameRun(live, eventRun) || !matches(live, candidate)) return;
  const newest = await latestRun(api, candidate, live.profile);
  if (!newest || !sameRun(newest, live)) return;
  await current(api, candidate);
  if (candidate.trusted) {
    const previous = await latest(api, candidate.head, tracker(candidate.number));
    if (previous?.description !== candidate.merge) {
      try {
        await cancelCandidate(api, previous?.description ?? "");
      } catch {
        console.warn("::warning::Previous candidate cancellation incomplete");
      }
      await publish(api, candidate.head, tracker(candidate.number), "success", candidate.merge);
    }
  }
  if (live.status !== "completed" || live.conclusion !== "success") return;
  requireCondition(live.title === title(candidate, live.profile), "Native run does not identify current merge SHA");
  const ready: { provider: Provider; deadline: number }[] = [];
  let planningFailed = false;
  try {
    await independent(providers.map((provider) => async () => {
      const deadline = await plan(api, candidate, live.profile, provider, live.updatedAt + timeout);
      if (deadline !== undefined) ready.push({ provider, deadline });
    }));
  } catch {
    planningFailed = true;
  }
  if (ready.length) {
    const job = live.profile === "external" ? "unit-tests" : "release-github";
    const jobs = object(await api.github("actions/runs/" + live.id + "/attempts/" + live.attempt + "/jobs?per_page=100"));
    requireCondition(array(jobs.jobs).some((entry) => {
      const value = object(entry);
      return value.name === job && value.conclusion === "success";
    }), "Native required job not successful");
    const selected = api.select(candidate);
    const selection = live.profile === "release" ? new Set<string>([...keys.circleci, ...keys.semaphore]) : selected;
    await current(api, candidate);
    const currentRun = await latestRun(api, candidate, live.profile);
    requireCondition(currentRun && sameRun(currentRun, live) && currentRun.status === "completed" && currentRun.conclusion === "success", "Native run changed");
    await independent(ready.map(({ provider, deadline }) => () => dispatch(api, project, candidate, live.profile, provider, deadline, selection)));
  }
  requireCondition(!planningFailed, "Provider planning failed");
}

async function recover(api: Api, project: string, candidate: Candidate, profile: Profile): Promise<void> {
  const run = await latestRun(api, candidate, profile);
  if (run) await handleRun(api, project, candidate, run);
}

async function retry(api: Api, candidate: Candidate, request: string): Promise<Profile> {
  const match = /^(external|release)-(circleci|semaphore):([0-9a-f]{40}):([1-9]\d*)$/.exec(request);
  requireCondition(match && match[3] === candidate.merge, "Invalid retry candidate");
  const profile: Profile = match[1] === "release" ? "release" : "external";
  const provider: Provider = match[2] === "circleci" ? "circleci" : "semaphore";
  requireCondition(profile !== "release" || candidate.release, "Release profile not active");
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  requireCondition(status && String(status.id) === match[4] && status.state !== "pending", "Stale or nonterminal retry");
  // The operator must confirm any possibly started execution has ended.
  await current(api, candidate);
  await publish(api, candidate.merge, name, "pending", "Awaiting dispatch " + (api.now() + timeout));
  return profile;
}

async function weeklyReconcile(api: Api, project: string, expected: string): Promise<void> {
  const status = await latest(api, expected, weeklyContext);
  if (status?.state !== "pending") return;
  const result = await state(api, project, status, expected, true);
  if (result === "pending") return;
  await publish(api, expected, weeklyContext, result, status.description, status.targetUrl);
  requireCondition(result === "success", "Weekly validation failed");
}

async function weeklyDispatch(api: Api, project: string): Promise<void> {
  const expected = sha(api.git(["rev-parse", "HEAD"]));
  const previous = await latest(api, expected, weeklyContext);
  if (previous?.state === "pending") {
    await weeklyReconcile(api, project, expected);
    return;
  }
  // A native rerun of the same weekly controller cannot launch another job.
  // A later scheduled run on an unchanged main SHA is a new weekly check.
  if (previous?.targetUrl === api.targetUrl) {
    requireCondition(previous.state === "success", "Weekly retry requires investigation");
    return;
  }
  await publish(api, expected, weeklyContext, "pending", "Dispatching weekly checks");
  let run: ProviderRun;
  try {
    run = await triggerSemaphore(api, project, expected, ["mutation", "perf", "code_analysis"]);
  } catch {
    await publish(api, expected, weeklyContext, "failure", "Weekly dispatch failed");
    throw new Error("Weekly dispatch failed");
  }
  await publish(api, expected, weeklyContext, "pending", encodeRun(run));
  await weeklyReconcile(api, project, expected);
}

export async function runController(api: Api, project: string, argument: string, event: string, payload: JsonObject): Promise<void> {
  if (argument === "weekly") {
    requireCondition(event === "schedule", "Invalid weekly event");
    await weeklyDispatch(api, project);
    return;
  }
  if (argument.startsWith("weekly:")) {
    await weeklyReconcile(api, project, sha(argument.slice(7)));
    return;
  }
  const lifecycle = /^lifecycle:([1-9]\d*):([0-9a-f]{40})$/.exec(argument);
  if (lifecycle) {
    const number = integer(Number(lifecycle[1]));
    const pull = object(await api.github("pulls/" + number));
    const previous = await latest(api, lifecycle[2], tracker(number));
    if (previous && (pull.state !== "open" || previous.description !== pull.merge_commit_sha)) await cancelCandidate(api, previous.description);
    return;
  }
  requireCondition(/^[1-9]\d*$/.test(argument), "Invalid PR number");
  const candidate = await readCandidate(api, integer(Number(argument)));
  if (!candidate) return;
  const tasks: (() => Promise<void>)[] = [];
  if (event === "workflow_dispatch") {
    const request = object(payload.inputs ?? {}).retry_external ?? "";
    if (request !== "") {
      const profile = await retry(api, candidate, string(request));
      tasks.push(() => recover(api, project, candidate, profile));
    } else {
      tasks.push(() => recover(api, project, candidate, "external"));
      if (candidate.release) tasks.push(() => recover(api, project, candidate, "release"));
    }
  } else if (event === "workflow_run") {
    tasks.push(() => handleRun(api, project, candidate, runInfo(payload.workflow_run)));
  }
  tasks.push(() => reconcile(api, project, candidate));
  await independent(tasks);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    await runController(createApi(env, process.cwd()), env.EXTERNAL_SEMAPHORE_PROJECT ?? "", string(process.argv[2]), string(env.GITHUB_EVENT_NAME), object(JSON.parse(readFileSync(string(env.GITHUB_EVENT_PATH), "utf8"))));
  } catch {
    console.error("::error::External CI controller failed; check candidate status and provider records");
    process.exitCode = 1;
  }
}
