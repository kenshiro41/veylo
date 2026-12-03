import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  createApi,
  encodeRun,
  keys,
  latest,
  object,
  providers,
  publish,
  requireCondition,
  sha,
  string,
  timeout,
  weeklyContext,
} from "./external-ci-api.ts";
import type {
  Api,
  Candidate,
  JsonObject,
  Profile,
  Provider,
  ProviderRun,
  Verification,
} from "./external-ci-api.ts";
import {
  cancelCandidate,
  dispatch,
  independent,
  plan,
  reconcile,
  retry,
  state,
} from "./external-ci-dispatch.ts";
import { inputDiagnostic, lifecycleEvent, manualCandidate, prNumber } from "./external-ci-input.ts";
import {
  current,
  latestRun,
  matches,
  nativeResult,
  profileActive,
  readCandidate,
  recordNative,
  runInfo,
  sameRun,
  tracker,
  verifyGate,
} from "./external-ci-native.ts";
import type { Run } from "./external-ci-native.ts";
import { prepareSemaphore } from "./external-ci-provider.ts";

async function findLiveRun(
  api: Api,
  candidate: Candidate,
  eventRun: Run,
): Promise<Run | undefined> {
  if (!matches(eventRun, candidate)) return undefined;
  const live = runInfo(await api.github("actions/runs/" + eventRun.id));
  if (!sameRun(live, eventRun) || !matches(live, candidate)) return undefined;
  const newest = await latestRun(api, candidate, live.profile);
  if (!newest || !sameRun(newest, live)) return undefined;
  if (!profileActive(await current(api, candidate), live.profile)) return undefined;
  return live;
}

async function trackCandidate(api: Api, candidate: Candidate): Promise<void> {
  if (!candidate.trusted) return;
  const previous = await latest(api, candidate.head, tracker(candidate.number));
  if (previous?.description === candidate.merge) return;
  try {
    await cancelCandidate(api, previous?.description ?? "");
  } catch {
    console.warn("::warning::Previous candidate cancellation incomplete");
  }
  await publish(api, candidate.head, tracker(candidate.number), {
    state: "success",
    description: candidate.merge,
  });
}

async function acceptNative(api: Api, candidate: Candidate, live: Run): Promise<boolean> {
  let native: Verification;
  try {
    native = await nativeResult(api, candidate, live);
  } catch {
    // An unavailable jobs API must not leave a previous attempt's success.
    await recordNative(api, candidate, live, "failure");
    throw new Error("Native job evidence unavailable");
  }
  if (!(await recordNative(api, candidate, live, native))) return false;
  if (native === "success") return true;
  requireCondition(
    live.status !== "completed" || live.conclusion !== "success",
    "Native required job not successful",
  );
  return false;
}

type ReadyProvider = { provider: Provider; deadline: number };

async function launchReady(
  api: Api,
  project: string,
  candidate: Candidate,
  { live, ready }: { live: Run; ready: ReadyProvider[] },
): Promise<void> {
  if (ready.length === 0) return;
  const selected = api.select(candidate);
  const selection =
    live.profile === "release" ? new Set<string>([...keys.circleci, ...keys.semaphore]) : selected;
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
          dispatch(api, project, candidate, { native: live, provider, deadline, selection }),
    ),
  );
}

async function handleRun(
  api: Api,
  project: string,
  candidate: Candidate,
  eventRun: Run,
): Promise<void> {
  const live = await findLiveRun(api, candidate, eventRun);
  if (!live) return;
  await trackCandidate(api, candidate);
  if (!(await acceptNative(api, candidate, live))) return;
  const ready: ReadyProvider[] = [];
  let planningFailed = false;
  try {
    await independent(
      providers.map((provider) => async () => {
        const deadline = await plan(api, candidate, {
          profile: live.profile,
          provider,
          initialDeadline: live.updatedAt + timeout,
        });
        if (deadline !== undefined) ready.push({ provider, deadline });
      }),
    );
  } catch {
    planningFailed = true;
  }
  await launchReady(api, project, candidate, { live, ready });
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

async function weeklyReconcile(api: Api, project: string, expected: string): Promise<void> {
  const status = await latest(api, expected, weeklyContext);
  if (status?.state !== "pending") return;
  const result = await state(api, project, status, { expected, weekly: true });
  if (result === "pending") return;
  await publish(api, expected, weeklyContext, {
    state: result,
    description: status.description,
    targetUrl: status.targetUrl,
  });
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
  const launch = await prepareSemaphore(api, project, {
    candidateSha: expected,
    checks: ["mutation", "perf", "code_analysis"],
  });
  await publish(api, expected, weeklyContext, {
    state: "pending",
    description: "Dispatching weekly checks",
  });
  let run: ProviderRun;
  try {
    run = await launch();
  } catch {
    await publish(api, expected, weeklyContext, {
      state: "failure",
      description: "Weekly dispatch failed",
    });
    throw new Error("Weekly dispatch failed");
  }
  await publish(api, expected, weeklyContext, { state: "pending", description: encodeRun(run) });
  await weeklyReconcile(api, project, expected);
}

function enabled(value: unknown): boolean {
  return value === true || value === "true";
}

async function dispatchTasks(
  api: Api,
  project: string,
  candidate: Candidate,
  inputs: JsonObject,
): Promise<(() => Promise<void>)[] | undefined> {
  const request = inputs.retry_external ?? "";
  if (enabled(inputs.verify_only)) {
    requireCondition(request === "", "Verification cannot retry external checks");
    await verifyGate(api, candidate, enabled(inputs.verify_release));
    return undefined;
  }
  requireCondition(!enabled(inputs.verify_release), "Release verification requires verify_only");
  if (request !== "") {
    const profile = await retry(api, candidate, string(request));
    return [() => recover(api, project, candidate, profile)];
  }
  return [
    () => recover(api, project, candidate, "external"),
    async () => {
      if (profileActive(await current(api, candidate), "release"))
        await recover(api, project, candidate, "release");
    },
  ];
}

type ControllerEvent = { event: string; payload: JsonObject };

async function runPr(
  api: Api,
  project: string,
  argument: string,
  { event, payload }: ControllerEvent,
): Promise<void> {
  const number = prNumber(argument);
  const eventRun = event === "workflow_run" ? runInfo(payload.workflow_run) : undefined;
  const candidate = await readCandidate(api, number);
  if (!candidate) {
    const inputs = event === "workflow_dispatch" ? object(payload.inputs ?? {}) : {};
    requireCondition(!enabled(inputs.verify_only), "Cannot verify a closed PR");
    return;
  }
  let tasks: (() => Promise<void>)[] = [];
  if (event === "workflow_dispatch") {
    const requested = await dispatchTasks(api, project, candidate, object(payload.inputs ?? {}));
    if (requested === undefined) return;
    tasks = requested;
  } else if (eventRun) {
    tasks.push(() => handleRun(api, project, candidate, eventRun));
  }
  tasks.push(() => reconcile(api, project, candidate));
  await independent(tasks);
}

async function handleLifecycle(api: Api, number: number, head: string): Promise<void> {
  const pull = object(await api.github("pulls/" + number));
  const previous = await latest(api, head, tracker(number));
  if (previous && (pull.state !== "open" || previous.description !== pull.merge_commit_sha))
    await cancelCandidate(api, previous.description);
}

export async function runController(
  api: Api,
  project: string,
  argument: string,
  input: ControllerEvent,
): Promise<void> {
  if (input.event === "workflow_dispatch") manualCandidate(input.payload, argument);
  if (argument === "weekly") {
    requireCondition(input.event === "schedule", "Invalid weekly event");
    await weeklyDispatch(api, project);
    return;
  }
  if (argument.startsWith("weekly:")) {
    await weeklyReconcile(api, project, sha(argument.slice(7)));
    return;
  }
  const lifecycle = /^lifecycle:([1-9]\d*):([0-9a-f]{40})$/.exec(argument);
  if (lifecycle) {
    requireCondition(input.event === "workflow_run", "Invalid lifecycle event");
    lifecycleEvent(input.payload);
    await handleLifecycle(api, prNumber(lifecycle[1]), lifecycle[2]);
    return;
  }
  await runPr(api, project, argument, input);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const env = process.env;
    await runController(
      createApi(env, process.cwd()),
      env.EXTERNAL_SEMAPHORE_PROJECT ?? "",
      string(process.argv[2]),
      {
        event: string(env.GITHUB_EVENT_NAME),
        payload: object(JSON.parse(readFileSync(string(env.GITHUB_EVENT_PATH), "utf8"))),
      },
    );
  } catch (error) {
    console.error("::error::External CI controller: " + inputDiagnostic(error));
    process.exitCode = 1;
  }
}
