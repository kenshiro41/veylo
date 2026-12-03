import {
  context,
  decodeRun,
  failureClass,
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
import { current } from "./external-ci-native.ts";
import { cancel, circleState, semaphoreState } from "./external-ci-provider.ts";
import { decodeStatus, expired, unsafeDescription } from "./external-ci-record.ts";
export { dispatch, plan, retry } from "./external-ci-launch.ts";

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
