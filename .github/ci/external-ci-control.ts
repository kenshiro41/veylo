import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  array,
   context,
  createApi,
  decodeRun,
  encodeRun,
  integer,
  keys,
  latest,
  object,
  profiles,
  providers,
  publish,
  requireCondition,
   sha,
  string,
  timeout,
  timestamp,
   weeklyContext,
} from "./external-ci-api.ts";
import { cancel, circleState, prepareCircle, prepareSemaphore, semaphoreState } from "./external-ci-provider.ts";
import type {
  Api,
  Candidate,
  JsonObject,
  Profile,
  Provider,
  ProviderRun,
  Status,
  Verification,
} from "./external-ci-api.ts";

const noChecks = "No applicable checks";
const unknownDispatch = "Dispatch outcome unknown; verify provider before retry";
const expired = "Timed out: Awaiting dispatch";
const workflows = { external: "pr-tests.yml", release: "release-candidate.yml" } as const;
const nativeContext = (profile: Profile) => "veylo/candidate-v1-" + profile + "-native";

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
    if (awaiting && Number.isSafeInteger(Number(awaiting[1])))
      return { kind: "awaiting", deadline: Number(awaiting[1]) };
    if (status.description === "Dispatching") return { kind: "dispatching" };
  }
  return { kind: "invalid" };
}

type Run = {
  id: number;
  sequence: number;
  attempt: number;
  profile: Profile;
  head: string;
  title: string;
  status: string;
  conclusion: unknown;
  updatedAt: number;
  pulls: unknown[];
};

function runInfo(input: unknown): Run {
  const run = object(input);
  const profile =
    run.path === ".github/workflows/pr-tests.yml"
      ? "external"
      : run.path === ".github/workflows/release-candidate.yml"
        ? "release"
        : undefined;
  requireCondition(profile && run.event === "pull_request", "Unexpected workflow");
  return {
    id: integer(run.id),
    sequence: integer(run.run_number),
    attempt: integer(run.run_attempt),
    profile,
    head: sha(run.head_sha),
    title: string(run.display_title),
    status: string(run.status),
    conclusion: run.conclusion,
    updatedAt: timestamp(run.updated_at),
    pulls: array(run.pull_requests),
  };
}

function matches(run: Run, candidate: Candidate): boolean {
  if (run.pulls.length !== 1 || (run.head !== candidate.head && run.head !== candidate.merge))
    return false;
  const pull = object(run.pulls[0]);
  return (
    pull.number === candidate.number &&
    object(pull.head).sha === candidate.head &&
    object(pull.base).sha === candidate.base
  );
}

function sameRun(a: Run, b: Run): boolean {
  return (
    a.id === b.id && a.sequence === b.sequence && a.attempt === b.attempt && a.profile === b.profile
  );
}

function title(candidate: Candidate, profile: Profile): string {
  return (
    (profile === "external" ? "PR tests" : "Release candidate checks") +
    " [" +
    candidate.merge +
    "]"
  );
}

async function latestRun(
  api: Api,
  candidate: Candidate,
  profile: Profile,
): Promise<Run | undefined> {
  const pages = await api.pages(
    "actions/workflows/" +
      workflows[profile] +
      "/runs?event=pull_request&head_sha=" +
      candidate.head +
      "&per_page=100",
  );
  const runs = pages
    .flatMap((page) => array(object(page).workflow_runs))
    .map(runInfo)
    .filter((run) => run.profile === profile && matches(run, candidate));
  return runs.toSorted((a, b) => b.sequence - a.sequence || b.attempt - a.attempt)[0];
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
    number,
    head: sha(head.sha),
    base: sha(base.sha),
    merge: sha(pull.merge_commit_sha),
    trusted:
      head.repo !== null &&
      object(head.repo).full_name === api.repository &&
      object(pull.user).login !== "dependabot[bot]",
    release: array(pull.labels).some((label) => object(label).name === "release-candidate"),
  };
}

// The label activates a profile; it is not part of the shared candidate identity.
function sameCandidate(actual: Candidate | undefined, expected: Candidate): actual is Candidate {
  return (
    !!actual &&
    actual.number === expected.number &&
    actual.head === expected.head &&
    actual.base === expected.base &&
    actual.merge === expected.merge &&
    actual.trusted === expected.trusted
  );
}

function profileActive(candidate: Candidate, profile: Profile): boolean {
  return profile === "external" || candidate.release;
}

async function current(api: Api, candidate: Candidate): Promise<Candidate> {
  const actual = await readCandidate(api, candidate.number);
  requireCondition(sameCandidate(actual, candidate), "Candidate changed");
  return actual;
}

async function independent(tasks: (() => Promise<void>)[]): Promise<void> {
  let failed = false;
  for (const task of tasks) {
    try {
      await task();
    } catch {
      failed = true;
      console.error(
        "::warning::External CI operation failed; inspect durable status before retrying",
      );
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
  await independent(
    profiles.flatMap((profile) =>
      providers.map((provider) => async () => {
        const name = context(profile, provider);
        const status = await latest(api, previous, name);
        if (status?.state !== "pending") return;
        await bestEffortCancel(api, status);
        await publish(api, previous, name, { state: "failure", description: "Superseded candidate" });
      }),
    ),
  );
}

async function state(
  api: Api,
  project: string,
  status: Status,
  expected: string,
  weekly = false,
): Promise<Verification> {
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
      const result = await semaphoreState(api, project, run, { expected: expected, weeklyDeadline: deadline });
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
      const result =
        run.provider === "circleci"
          ? await circleState(api, run, expected)
          : await semaphoreState(api, project, run, { expected: expected });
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
  await independent(
    profiles.flatMap((profile) =>
      providers.map((provider) => async () => {
        const name = context(profile, provider);
        const status = await latest(api, candidate.merge, name);
        if (status?.state !== "pending") return;
        const record = decodeStatus(status, provider);
        if (record.kind === "dispatching" || record.kind === "invalid") {
          await current(api, candidate);
          await publish(api, candidate.merge, name, { state: "failure", description: record.kind === "dispatching" ? unknownDispatch : "Invalid dispatch record" });
          return;
        }
        const result = await state(api, project, status, candidate.merge);
        if (result === "pending") return;
        await current(api, candidate);
        if ((await latest(api, candidate.merge, name))?.id !== status.id) return;
        requireCondition(
          result !== "success" || record.kind === "recorded",
          "Invalid success record",
        );
        await publish(api, candidate.merge, name, { state: result, description: record.kind === "awaiting" ? expired : status.description });
      }),
    ),
  );
}

async function plan(
  api: Api,
  candidate: Candidate,
  profile: Profile,
  provider: Provider,
  initialDeadline: number,
): Promise<number | undefined> {
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  const record = decodeStatus(status, provider);
  switch (record.kind) {
    case "missing":
    case "awaiting": {
      const deadline = record.kind === "missing" ? initialDeadline : record.deadline;
      if (api.now() > deadline) {
        await current(api, candidate);
        await publish(api, candidate.merge, name, { state: "failure", description: expired });
        throw new Error(expired);
      }
      if (record.kind === "missing") {
        await current(api, candidate);
        await publish(api, candidate.merge, name, { state: "pending", description: "Awaiting dispatch " + deadline });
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
      await publish(api, candidate.merge, name, { state: "failure", description: record.kind === "dispatching" ? unknownDispatch : "Invalid dispatch record" });
      throw new Error("Unsafe dispatch record");
  }
}

// Only a completed launch attempt can be ambiguous. A known-unsent attempt
// retains its original deadline on retryable preflight errors.
type LaunchReadiness =
  | "ready"
  | "expired"
  | "superseded"
  | "profile-inactive"
  | "native-changed"
  | "read-unavailable";

async function launchReadiness(
  api: Api,
  candidate: Candidate,
  deadline: number,
  profile: Profile,
  native?: Run,
): Promise<LaunchReadiness> {
  if (api.now() > deadline) return "expired";
  let nativeCurrent = true;
  if (native) {
    const newest = await latestRun(api, candidate, native.profile);
    nativeCurrent =
      !!newest &&
      sameRun(newest, native) &&
      newest.status === "completed" &&
      newest.conclusion === "success" &&
      newest.title === native.title;
  }
  // Candidate read is the last awaited operation before dispatch. Even if
  // the native run disappeared, distinguish a superseded candidate.
  const actual = await readCandidate(api, candidate.number);
  if (api.now() > deadline) return "expired";
  if (!sameCandidate(actual, candidate)) return "superseded";
  if (!profileActive(actual, profile)) return "profile-inactive";
  return nativeCurrent ? "ready" : "native-changed";
}

async function rejectUnsent(
  api: Api,
  candidate: Candidate,
  name: string,
  deadline: number,
  reason: Exclude<LaunchReadiness, "ready">,
): Promise<never> {
  if (reason === "expired" || api.now() > deadline) {
    await publish(api, candidate.merge, name, { state: "failure", description: expired });
    throw new Error(expired);
  }
  if (reason === "superseded") {
    await publish(api, candidate.merge, name, { state: "failure", description: "Candidate changed before dispatch" });
    throw new Error("Candidate changed before dispatch");
  }
  // A disabled release profile, native rerun or transient read failure is
  // known-unsent. Re-enabling the profile may recover within the same deadline.
  await publish(api, candidate.merge, name, { state: "pending", description: "Awaiting dispatch " + deadline });
  throw new Error("Dispatch not sent; recheck intent and candidate evidence");
}

async function dispatch(
  api: Api,
  project: string,
  candidate: Candidate,
  native: Run,
  provider: Provider,
  deadline: number,
  selection: Set<string>,
): Promise<void> {
  const name = context(native.profile, provider);
  const requested = keys[provider].filter((key) => selection.has(key));
  const initial = await launchReadiness(api, candidate, deadline, native.profile);
  if (initial !== "ready") await rejectUnsent(api, candidate, name, deadline, initial);
  if (!requested.length) {
    await publish(api, candidate.merge, name, { state: "success", description: noChecks });
    return;
  }
  if (!candidate.trusted) {
    await publish(api, candidate.merge, name, { state: "failure", description: "External checks require trusted candidate" });
    throw new Error("Untrusted candidate");
  }

  // YAML validation and payload preparation are not execution POSTs.
  // If preparation fails, the original Awaiting dispatch record is recoverable.
  const launch =
    provider === "circleci"
      ? prepareCircle(api, candidate, requested)
      : await prepareSemaphore(api, project, { candidateSha: candidate.merge, checks: requested, candidate: candidate });
  const prepared = await launchReadiness(api, candidate, deadline, native.profile, native);
  if (prepared !== "ready") await rejectUnsent(api, candidate, name, deadline, prepared);

  // No execution POST is allowed until the intent write succeeds.
  let readiness: LaunchReadiness;
  try {
    await publish(api, candidate.merge, name, { state: "pending", description: "Dispatching" });
    readiness = await launchReadiness(api, candidate, deadline, native.profile, native);
  } catch {
    // Even if the intent write committed before its response was lost,
    // this invocation has not invoked the execution POST. Restore the
    // original deadline; if restoration also fails, stop conservatively.
    return rejectUnsent(api, candidate, name, deadline, "read-unavailable");
  }
  if (readiness !== "ready") await rejectUnsent(api, candidate, name, deadline, readiness);
  // Check again after the last awaited operation. launch() immediately invokes
  // the non-idempotent request; no intervening I/O or await is permitted.
  if (api.now() > deadline) await rejectUnsent(api, candidate, name, deadline, "expired");

  let run: ProviderRun;
  try {
    run = await launch();
  } catch {
    await publish(api, candidate.merge, name, { state: "failure", description: unknownDispatch });
    throw new Error(unknownDispatch);
  }
  // A lost ID write leaves Dispatching and must never cause automatic re-POST.
  await publish(api, candidate.merge, name, { state: "pending", description: encodeRun(run) });
}

// Native evidence is attempt-specific. Provider evidence is not.
// No success is emitted for a skipped/neutral job or missing attempt record.
async function nativeResult(api: Api, candidate: Candidate, run: Run): Promise<Verification> {
  if (run.title !== title(candidate, run.profile)) return "failure";
  if (run.status !== "completed") return "pending";
  if (run.conclusion !== "success") return "failure";
  const name = run.profile === "external" ? "unit-tests" : "release-github";
  const pages = await api.pages(
    "actions/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=100",
  );
  const jobs = pages
    .flatMap((page) => array(object(page).jobs))
    .map(object)
    .filter((job) => job.name === name);
  return jobs.length === 1 && jobs[0].conclusion === "success" ? "success" : "failure";
}

async function recordNative(
  api: Api,
  candidate: Candidate,
  run: Run,
  result: Verification,
): Promise<boolean> {
  const description = "GitHub " + run.id + "." + run.attempt + " " + result;
  const name = nativeContext(run.profile);
  const previous = await latest(api, candidate.merge, name);
  const newest = await latestRun(api, candidate, run.profile);
  if (
    !newest ||
    !sameRun(newest, run) ||
    newest.status !== run.status ||
    newest.conclusion !== run.conclusion ||
    newest.title !== run.title
  )
    return false;
  if (!profileActive(await current(api, candidate), run.profile)) return false;
  if (previous?.state !== result || previous.description !== description) {
    await publish(api, candidate.merge, name, { state: result, description: description });
  }
  return true;
}

async function handleRun(
  api: Api,
  project: string,
  candidate: Candidate,
  eventRun: Run,
): Promise<void> {
  if (!matches(eventRun, candidate)) return;
  const live = runInfo(await api.github("actions/runs/" + eventRun.id));
  if (!sameRun(live, eventRun) || !matches(live, candidate)) return;
  const newest = await latestRun(api, candidate, live.profile);
  if (!newest || !sameRun(newest, live)) return;
  if (!profileActive(await current(api, candidate), live.profile)) return;
  if (candidate.trusted) {
    const previous = await latest(api, candidate.head, tracker(candidate.number));
    if (previous?.description !== candidate.merge) {
      try {
        await cancelCandidate(api, previous?.description ?? "");
      } catch {
        console.warn("::warning::Previous candidate cancellation incomplete");
      }
      await publish(api, candidate.head, tracker(candidate.number), { state: "success", description: candidate.merge });
    }
  }
  let native: Verification;
  try {
    native = await nativeResult(api, candidate, live);
  } catch {
    // An unavailable jobs API must not leave a previous attempt's success.
    await recordNative(api, candidate, live, "failure");
    throw new Error("Native job evidence unavailable");
  }
  if (!(await recordNative(api, candidate, live, native))) return;
  if (native !== "success") {
    requireCondition(
      live.status !== "completed" || live.conclusion !== "success",
      "Native required job not successful",
    );
    return;
  }
  const ready: { provider: Provider; deadline: number }[] = [];
  let planningFailed = false;
  try {
    await independent(
      providers.map((provider) => async () => {
        const deadline = await plan(
          api,
          candidate,
          live.profile,
          provider,
          live.updatedAt + timeout,
        );
        if (deadline !== undefined) ready.push({ provider, deadline });
      }),
    );
  } catch {
    planningFailed = true;
  }
  if (ready.length) {
    const selected = api.select(candidate);
    const selection =
      live.profile === "release"
        ? new Set<string>([...keys.circleci, ...keys.semaphore])
        : selected;
    await current(api, candidate);
    const currentRun = await latestRun(api, candidate, live.profile);
    requireCondition(
      currentRun &&
        sameRun(currentRun, live) &&
        currentRun.status === "completed" &&
        currentRun.conclusion === "success",
      "Native run changed",
    );
    await independent(
      ready.map(
        ({ provider, deadline }) =>
          () =>
            dispatch(api, project, candidate, live, provider, deadline, selection),
      ),
    );
  }
  requireCondition(!planningFailed, "Provider planning failed");
}

async function recover(
  api: Api,
  project: string,
  candidate: Candidate,
  profile: Profile,
): Promise<void> {
  const run = await latestRun(api, candidate, profile);
  if (run) await handleRun(api, project, candidate, run);
}

async function retry(api: Api, candidate: Candidate, request: string): Promise<Profile> {
  const match = /^(external|release)-(circleci|semaphore):([0-9a-f]{40}):([1-9]\d*)$/.exec(request);
  requireCondition(match && match[3] === candidate.merge, "Invalid retry candidate");
  const profile: Profile = match[1] === "release" ? "release" : "external";
  const provider: Provider = match[2] === "circleci" ? "circleci" : "semaphore";
  requireCondition(
    profileActive(await current(api, candidate), profile),
    "Release profile not active",
  );
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  requireCondition(
    status && String(status.id) === match[4] && status.state !== "pending",
    "Stale or nonterminal retry",
  );
  // The operator must confirm any possibly started execution has ended.
  requireCondition(
    profileActive(await current(api, candidate), profile),
    "Release profile not active",
  );
  await publish(api, candidate.merge, name, { state: "pending", description: "Awaiting dispatch " + (api.now() + timeout) });
  return profile;
}

async function weeklyReconcile(api: Api, project: string, expected: string): Promise<void> {
  const status = await latest(api, expected, weeklyContext);
  if (status?.state !== "pending") return;
  const result = await state(api, project, status, expected, true);
  if (result === "pending") return;
  await publish(api, expected, weeklyContext, { state: result, description: status.description, targetUrl: status.targetUrl });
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
  // Weekly uses the same preparation/launch boundary. The candidate is a
  // fixed main commit rather than a mutable PR.
  const launch = await prepareSemaphore(api, project, { candidateSha: expected, checks: [
    "mutation",
    "perf",
    "code_analysis",
  ] });
  await publish(api, expected, weeklyContext, { state: "pending", description: "Dispatching weekly checks" });
  let run: ProviderRun;
  try {
    run = await launch();
  } catch {
    await publish(api, expected, weeklyContext, { state: "failure", description: "Weekly dispatch failed" });
    throw new Error("Weekly dispatch failed");
  }
  await publish(api, expected, weeklyContext, { state: "pending", description: encodeRun(run) });
  await weeklyReconcile(api, project, expected);
}

async function verifyGate(api: Api, candidate: Candidate, requireRelease: boolean): Promise<void> {
  requireCondition(!requireRelease || candidate.release, "Release candidate label is missing");
  const activeProfiles: Profile[] = candidate.release ? ["external", "release"] : ["external"];
  const checked: Run[] = [];
  for (const profile of activeProfiles) {
    const run = await latestRun(api, candidate, profile);
    requireCondition(
      run && (await nativeResult(api, candidate, run)) === "success",
      "Latest native validation not successful",
    );
    const native = await latest(api, candidate.merge, nativeContext(profile));
    requireCondition(
      native?.state === "success" &&
        native.description === "GitHub " + run.id + "." + run.attempt + " success",
      "Native status is stale or absent",
    );
    for (const provider of providers) {
      const status = await latest(api, candidate.merge, context(profile, provider));
      const record = decodeStatus(status, provider);
      requireCondition(
        status?.state === "success" && (record.kind === "recorded" || record.kind === "skipped"),
        "Provider validation not successful",
      );
    }
    checked.push(run);
  }
  for (const run of checked) {
    const newest = await latestRun(api, candidate, run.profile);
    requireCondition(
      newest &&
        sameRun(newest, run) &&
        newest.status === "completed" &&
        newest.conclusion === "success",
      "Native validation changed during verification",
    );
  }
  // Verification covers the active profile set, so a changed label requires
  // a fresh verification, not invalidation of either profile's provider evidence.
  const actual = await current(api, candidate);
  requireCondition(
    actual.release === candidate.release && (!requireRelease || actual.release),
    "Release eligibility changed during verification",
  );
  console.log(
    "Verified candidate " + candidate.merge + " (point-in-time evidence; no merge authorization)",
  );
}

export async function runController(
  api: Api,
  project: string,
  argument: string,
  event: string,
  payload: JsonObject,
): Promise<void> {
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
    if (previous && (pull.state !== "open" || previous.description !== pull.merge_commit_sha))
      await cancelCandidate(api, previous.description);
    return;
  }
  requireCondition(/^[1-9]\d*$/.test(argument), "Invalid PR number");
  const candidate = await readCandidate(api, integer(Number(argument)));
  if (!candidate) {
    const inputs = event === "workflow_dispatch" ? object(payload.inputs ?? {}) : {};
    requireCondition(
      inputs.verify_only !== true && inputs.verify_only !== "true",
      "Cannot verify a closed PR",
    );
    return;
  }
  const tasks: (() => Promise<void>)[] = [];
  if (event === "workflow_dispatch") {
    const inputs = object(payload.inputs ?? {});
    const request = inputs.retry_external ?? "";
    if (inputs.verify_only === true || inputs.verify_only === "true") {
      requireCondition(request === "", "Verification cannot retry external checks");
      await verifyGate(
        api,
        candidate,
        inputs.verify_release === true || inputs.verify_release === "true",
      );
      return;
    }
    requireCondition(
      inputs.verify_release !== true && inputs.verify_release !== "true",
      "Release verification requires verify_only",
    );
    if (request !== "") {
      const profile = await retry(api, candidate, string(request));
      tasks.push(() => recover(api, project, candidate, profile));
    } else {
      tasks.push(() => recover(api, project, candidate, "external"));
      tasks.push(async () => {
        if (profileActive(await current(api, candidate), "release"))
          await recover(api, project, candidate, "release");
      });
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
    await runController(
      createApi(env, process.cwd()),
      env.EXTERNAL_SEMAPHORE_PROJECT ?? "",
      string(process.argv[2]),
      string(env.GITHUB_EVENT_NAME),
      object(JSON.parse(readFileSync(string(env.GITHUB_EVENT_PATH), "utf8"))),
    );
  } catch {
    console.error(
      "::error::External CI controller failed; check candidate status and provider records",
    );
    process.exitCode = 1;
  }
}
