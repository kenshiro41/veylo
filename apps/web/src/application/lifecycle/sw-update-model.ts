type DeferredUpdateReason = "unsaved" | "save-failed";

export type AppUpdateState =
  | { status: "idle" }
  | {
      status: "available";
      targetGeneration: string | null;
      controllerSwitched: boolean;
      dismissed: boolean;
      deferredReason?: DeferredUpdateReason;
    }
  | {
      status: "applying";
      targetGeneration: string | null;
      controllerSwitched: boolean;
    }
  | {
      status: "failed";
      dismissed: boolean;
    };

const GENERATION_PATTERN = /^[0-9a-f]{16}$/u;

export function isValidGeneration(value: unknown): value is string {
  return typeof value === "string" && GENERATION_PATTERN.test(value);
}

export function shouldAutoAlignController({
  documentGeneration,
  controllerGeneration,
  waitingGeneration,
}: {
  documentGeneration: string | null;
  controllerGeneration: string | null;
  waitingGeneration: string | null;
}): boolean {
  if (!isValidGeneration(documentGeneration)) return false;
  if (!isValidGeneration(waitingGeneration)) return false;
  if (waitingGeneration !== documentGeneration) return false;
  return controllerGeneration !== documentGeneration;
}

export function nextStateOnWaiting(
  prev: AppUpdateState,
  targetGeneration: string | null,
): AppUpdateState {
  if (prev.status === "applying" && prev.targetGeneration === targetGeneration) return prev;
  const dismissed =
    prev.status === "available" &&
    prev.targetGeneration === targetGeneration &&
    !prev.controllerSwitched &&
    prev.dismissed;
  const deferredReason =
    prev.status === "available" && prev.targetGeneration === targetGeneration
      ? prev.deferredReason
      : undefined;
  return {
    status: "available",
    targetGeneration,
    controllerSwitched: false,
    dismissed,
    ...(deferredReason ? { deferredReason } : {}),
  };
}

export function nextStateOnControllerSwitch(
  prev: AppUpdateState,
  {
    documentGeneration,
    controllerGeneration,
  }: {
    documentGeneration: string | null;
    controllerGeneration: string | null;
  },
): AppUpdateState {
  if (documentGeneration && controllerGeneration === documentGeneration) {
    return { status: "idle" };
  }
  const deferredReason = prev.status === "available" ? prev.deferredReason : undefined;
  return {
    status: "available",
    targetGeneration: controllerGeneration,
    controllerSwitched: true,
    dismissed: false,
    ...(deferredReason ? { deferredReason } : {}),
  };
}

export function nextStateOnSaveSettled(
  prev: AppUpdateState,
  { unsaved, saveFailed }: { unsaved: number; saveFailed: boolean },
): AppUpdateState {
  if (prev.status !== "available" || !prev.deferredReason) return prev;
  if (unsaved > 0 || saveFailed) return prev;
  return {
    status: "available",
    targetGeneration: prev.targetGeneration,
    controllerSwitched: prev.controllerSwitched,
    dismissed: prev.dismissed,
  };
}
