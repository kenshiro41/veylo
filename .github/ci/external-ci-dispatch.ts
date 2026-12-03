import {
  context,
  decodeRun,
  encodeRun,
  failureClass,
  keys,
  latest,
  profiles,
  providers,
  publish,
  requireCondition,
  timeout,
  trace,
} from "./external-ci-api.ts";
import type {
  Api,
  Candidate,
  Profile,
  Provider,
  ProviderRun,
  Status,
  Verification,
} from "./external-ci-api.ts";
import {
  current,
  latestRun,
  profileActive,
  readCandidate,
  sameCandidate,
  sameRun,
} from "./external-ci-native.ts";
import type { Run } from "./external-ci-native.ts";
import {
  cancel,
  circleState,
  inspectUnknownDispatch,
  prepareCircle,
  prepareSemaphore,
  semaphoreState,
} from "./external-ci-provider.ts";
import {
  decodeStatus,
  expired,
  noChecks,
  unknownDispatch,
  unsafeDescription,
} from "./external-ci-record.ts";

export async function independent(tasks: (() => Promise<void>)[]): Promise<void> {
  let failed = false;
  for (const task of tasks) {
    try {
      await task();
    } catch (error) {
      failed = true;
      trace("operation-failed", { classification: failureClass(error) });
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

export async function cancelCandidate(api: Api, previous: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(previous)) return;
  await independent(
    profiles.flatMap((profile) =>
      providers.map((provider) => async () => {
        const name = context(profile, provider);
        const status = await latest(api, previous, name);
        if (status?.state !== "pending") return;
        await bestEffortCancel(api, status);
        await publish(api, previous, name, {
          state: "failure",
          description: "Superseded candidate",
        });
      }),
    ),
  );
}

export async function state(
  api: Api,
  project: string,
  status: Status,
  { expected, weekly = false }: { expected: string; weekly?: boolean },
): Promise<Verification> {
  const run = decodeRun(status.description);
  const deadline = dispatchDeadline(status);
  if (weekly) {
    if (status.description === "Dispatching weekly checks") return "failure";
    if (run?.provider === "semaphore") {
      const result = await weeklyResult(api, project, run, { expected, deadline });
      if (result !== "pending") return result;
    }
  }
  if (api.now() > deadline) {
    await bestEffortCancel(api, status);
    return "failure";
  }
  if (!weekly && run) return providerResult(api, project, status, { run, expected, deadline });
  return "pending";
}

function dispatchDeadline(status: Status): number {
  const awaiting = /^Awaiting dispatch (\d+)$/.exec(status.description);
  const deadline = awaiting ? Number(awaiting[1]) : status.createdAt + timeout;
  requireCondition(Number.isSafeInteger(deadline) && deadline > 0, "Invalid dispatch deadline");
  return deadline;
}

// Weekly completion uses provider timestamps even when notification is late.
async function weeklyResult(
  api: Api,
  project: string,
  run: Extract<ProviderRun, { provider: "semaphore" }>,
  { expected, deadline }: { expected: string; deadline: number },
): Promise<Verification> {
  try {
    return await semaphoreState(api, project, run, { expected, weeklyDeadline: deadline });
  } catch {
    console.warn("::warning::Weekly result unavailable");
    return "pending";
  }
}

async function providerResult(
  api: Api,
  project: string,
  status: Status,
  { run, expected, deadline }: { run: ProviderRun; expected: string; deadline: number },
): Promise<Verification> {
  try {
    const result =
      run.provider === "circleci"
        ? await circleState(api, run, expected)
        : await semaphoreState(api, project, run, { expected });
    if (api.now() > deadline) {
      await bestEffortCancel(api, status);
      return "failure";
    }
    return result;
  } catch (error) {
    trace("result-unavailable", { run, expected, classification: failureClass(error) });
    console.warn("::warning::Provider result unavailable");
    return "pending";
  }
}

export async function reconcile(api: Api, project: string, candidate: Candidate): Promise<void> {
  await independent(
    profiles.flatMap((profile) =>
      providers.map(
        (provider) => () => reconcileProvider(api, project, candidate, { profile, provider }),
      ),
    ),
  );
}

async function reconcileProvider(
  api: Api,
  project: string,
  candidate: Candidate,
  { profile, provider }: { profile: Profile; provider: Provider },
): Promise<void> {
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  if (status?.state !== "pending") return;
  const record = decodeStatus(status, provider);
  const invalid = unsafeDescription(record);
  if (invalid !== undefined) {
    await current(api, candidate);
    await publish(api, candidate.merge, name, { state: "failure", description: invalid });
    return;
  }
  const result = await state(api, project, status, { expected: candidate.merge });
  trace("reconcile-result", {
    profile,
    provider,
    candidateSha: candidate.merge,
    statusId: status.id,
    result,
  });
  if (result === "pending") return;
  await current(api, candidate);
  if ((await latest(api, candidate.merge, name))?.id !== status.id) return;
  requireCondition(result !== "success" || record.kind === "recorded", "Invalid success record");
  await publish(api, candidate.merge, name, {
    state: result,
    description: record.kind === "awaiting" ? expired : status.description,
  });
}

export async function plan(
  api: Api,
  candidate: Candidate,
  {
    profile,
    provider,
    initialDeadline,
  }: { profile: Profile; provider: Provider; initialDeadline: number },
): Promise<number | undefined> {
  const name = context(profile, provider);
  const status = await latest(api, candidate.merge, name);
  const record = decodeStatus(status, provider);
  trace("plan", {
    profile,
    provider,
    candidateSha: candidate.merge,
    statusId: status?.id,
    record: record.kind,
  });
  switch (record.kind) {
    case "missing":
    case "awaiting":
      return planDeadline(api, candidate, name, {
        deadline: record.kind === "missing" ? initialDeadline : record.deadline,
        missing: record.kind === "missing",
      });
    case "recorded":
    case "skipped":
      return undefined;
    case "failed":
      throw new Error("External check requires explicit retry");
    case "dispatching":
    case "invalid":
      await current(api, candidate);
      await publish(api, candidate.merge, name, {
        state: "failure",
        description: record.kind === "dispatching" ? unknownDispatch : "Invalid dispatch record",
      });
      throw new Error("Unsafe dispatch record");
  }
}

async function planDeadline(
  api: Api,
  candidate: Candidate,
  name: string,
  { deadline, missing }: { deadline: number; missing: boolean },
): Promise<number> {
  if (api.now() > deadline) {
    await current(api, candidate);
    await publish(api, candidate.merge, name, { state: "failure", description: expired });
    throw new Error(expired);
  }
  if (missing) {
    await current(api, candidate);
    await publish(api, candidate.merge, name, {
      state: "pending",
      description: "Awaiting dispatch " + deadline,
    });
  }
  return deadline;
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
  { deadline, profile, native }: { deadline: number; profile: Profile; native?: Run },
): Promise<LaunchReadiness> {
  if (api.now() > deadline) return "expired";
  const nativeCurrent = native === undefined || (await nativeStillCurrent(api, candidate, native));
  // Candidate read is the last awaited operation before dispatch. Even if
  // the native run disappeared, distinguish a superseded candidate.
  const actual = await readCandidate(api, candidate.number);
  if (api.now() > deadline) return "expired";
  if (!sameCandidate(actual, candidate)) return "superseded";
  if (!profileActive(actual, profile)) return "profile-inactive";
  return nativeCurrent ? "ready" : "native-changed";
}

async function nativeStillCurrent(api: Api, candidate: Candidate, native: Run): Promise<boolean> {
  const newest = await latestRun(api, candidate, native.profile);
  return (
    !!newest &&
    sameRun(newest, native) &&
    newest.status === "completed" &&
    newest.conclusion === "success" &&
    newest.title === native.title
  );
}

async function rejectUnsent(
  api: Api,
  candidate: Candidate,
  {
    name,
    deadline,
    reason,
  }: { name: string; deadline: number; reason: Exclude<LaunchReadiness, "ready"> },
): Promise<never> {
  if (reason === "expired" || api.now() > deadline) {
    await publish(api, candidate.merge, name, { state: "failure", description: expired });
    throw new Error(expired);
  }
  if (reason === "superseded") {
    await publish(api, candidate.merge, name, {
      state: "failure",
      description: "Candidate changed before dispatch",
    });
    throw new Error("Candidate changed before dispatch");
  }
  // A disabled release profile, native rerun or transient read failure is
  // known-unsent. Re-enabling the profile may recover within the same deadline.
  await publish(api, candidate.merge, name, {
    state: "pending",
    description: "Awaiting dispatch " + deadline,
  });
  throw new Error("Dispatch not sent; recheck intent and candidate evidence");
}

export async function dispatch(
  api: Api,
  project: string,
  candidate: Candidate,
  {
    native,
    provider,
    deadline,
    selection,
  }: { native: Run; provider: Provider; deadline: number; selection: Set<string> },
): Promise<void> {
  const name = context(native.profile, provider);
  const requested = keys[provider].filter((key) => selection.has(key));
  trace("dispatch-selection", {
    provider,
    profile: native.profile,
    candidate,
    requested,
    deadline,
  });
  const initial = await launchReadiness(api, candidate, { deadline, profile: native.profile });
  if (initial !== "ready") await rejectUnsent(api, candidate, { name, deadline, reason: initial });
  if (!requested.length) {
    await publish(api, candidate.merge, name, { state: "success", description: noChecks });
    return;
  }
  if (!candidate.trusted) {
    await publish(api, candidate.merge, name, {
      state: "failure",
      description: "External checks require trusted candidate",
    });
    throw new Error("Untrusted candidate");
  }

  // YAML validation and payload preparation are not execution POSTs.
  // If preparation fails, the original Awaiting dispatch record is recoverable.
  const launch =
    provider === "circleci"
      ? prepareCircle(api, candidate, requested)
      : await prepareSemaphore(api, project, {
          candidateSha: candidate.merge,
          checks: requested,
          candidate: candidate,
        });
  const prepared = await launchReadiness(api, candidate, {
    deadline,
    profile: native.profile,
    native,
  });
  if (prepared !== "ready")
    await rejectUnsent(api, candidate, { name, deadline, reason: prepared });

  // No execution POST is allowed until the intent write succeeds.
  let readiness: LaunchReadiness;
  try {
    await publish(api, candidate.merge, name, { state: "pending", description: "Dispatching" });
    readiness = await launchReadiness(api, candidate, {
      deadline,
      profile: native.profile,
      native,
    });
  } catch {
    // Even if the intent write committed before its response was lost,
    // this invocation has not invoked the execution POST. Restore the
    // original deadline; if restoration also fails, stop conservatively.
    return rejectUnsent(api, candidate, { name, deadline, reason: "read-unavailable" });
  }
  if (readiness !== "ready")
    await rejectUnsent(api, candidate, { name, deadline, reason: readiness });
  // Check again after the last awaited operation. launch() immediately invokes
  // the non-idempotent request; no intervening I/O or await is permitted.
  if (api.now() > deadline)
    await rejectUnsent(api, candidate, { name, deadline, reason: "expired" });

  const launchedAt = api.now();
  let run: ProviderRun;
  try {
    run = await launch();
  } catch (error) {
    const classification = failureClass(error);
    trace("dispatch-failed", {
      provider,
      profile: native.profile,
      candidateSha: candidate.merge,
      classification,
    });
    const description =
      classification === "authorization" || classification === "request-rejected"
        ? "Dispatch rejected; inspect API diagnostics"
        : unknownDispatch;
    await publish(api, candidate.merge, name, { state: "failure", description });
    if (description === unknownDispatch)
      await inspectUnknownDispatch(api, project, candidate, provider, launchedAt);
    throw new Error(description, { cause: error });
  }
  // A lost ID write leaves Dispatching and must never cause automatic re-POST.
  trace("dispatch-accepted", {
    provider,
    profile: native.profile,
    candidateSha: candidate.merge,
    run,
  });
  await publish(api, candidate.merge, name, { state: "pending", description: encodeRun(run) });
}

export async function retry(api: Api, candidate: Candidate, request: string): Promise<Profile> {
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
  await publish(api, candidate.merge, name, {
    state: "pending",
    description: "Awaiting dispatch " + (api.now() + timeout),
  });
  return profile;
}
