import {
  readAutoLockMinutes,
  subscribeAutoLockMinutes,
} from "@/application/lifecycle/auto-lock.client";
import { subscribeDeviceConnection } from "@/application/lifecycle/device-connection.client";
import { startPwaInstallTracking } from "@/application/lifecycle/pwa-install.client";
import { startServiceWorkerUpdates } from "@/application/lifecycle/sw-update.client";
import { initPostHogErrorTracking } from "@/application/observability/error-tracking.client";
import { run } from "@/application/run-action.client";
import {
  initialize,
  lockVault,
  pollSync,
  report,
  resumeSync,
  refreshSession,
  useVault,
  watchVault,
} from "@/application/vault.client";
import { api, ApiError } from "@veylo/api-client";
import { SESSION_ACTIVITY_INTERVAL } from "@veylo/shared";

export function registerServiceWorker(onError: (cause: unknown) => void) {
  return startServiceWorkerUpdates({ onRegisterError: onError });
}

const leaving = (event: BeforeUnloadEvent) => {
  if (useVault.getState().phase === "open") window.dispatchEvent(new Event("veylo:flush"));
  if (!useVault.getState().unsaved) return;
  event.preventDefault();
};
// Lock only this tab on pagehide/freeze/BFCache restore so reloading, freezing, or closing a background tab never locks another open tab.
const hide = () => run(() => lockVault(false, false));
function flushHiddenVault(expired: () => boolean) {
  if (!expired() && useVault.getState().phase === "open") {
    window.dispatchEvent(new Event("veylo:flush"));
  }
}
function initializeBrowserApp() {
  run(initialize);
}

function sessionActivity() {
  let nextActivity = 0;
  return () => {
    const { session, phase } = useVault.getState();
    if (phase !== "open" || !session?.approved || performance.now() < nextActivity) return;
    nextActivity = performance.now() + SESSION_ACTIVITY_INTERVAL;
    api.v1.recordActivity(session.userId, session.deviceId).catch((error: unknown) => {
      if (useVault.getState().session !== session || !(error instanceof ApiError)) return;
      if (error.status === 401 || error.status === 409) {
        run(async () => {
          await refreshSession();
        });
      }
    });
  };
}

function pollVisibleVault() {
  if (document.hidden || !navigator.onLine) return;
  const { phase, bundle, session } = useVault.getState();
  if (session?.approved === false) return;
  if (phase === "locked" && bundle) return;
  pollSync();
}

export function subscribeBrowserLifecycle() {
  let last = Date.now();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const expired = () => {
    const idleTimeoutMs = readAutoLockMinutes() * 60_000;
    if (useVault.getState().phase !== "open" || Date.now() - last < idleTimeoutMs) return false;
    run(lockVault);
    return true;
  };
  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (useVault.getState().phase !== "open") return;
    const remaining = Math.max(0, last + readAutoLockMinutes() * 60_000 - Date.now());
    idleTimer = setTimeout(expired, remaining);
  };
  const resetIdleDeadline = () => {
    last = Date.now();
    scheduleIdle();
  };
  scheduleIdle();
  const notifyActivity = sessionActivity();
  const activity = (event: Event) => {
    if (expired()) return;
    resetIdleDeadline();
    if (event.isTrusted && !document.hidden && navigator.onLine) notifyActivity();
  };
  let wasOpen = useVault.getState().phase === "open";
  const unsubscribe = useVault.subscribe((state) => {
    const isOpen = state.phase === "open";
    if (isOpen && !wasOpen) resetIdleDeadline();
    else if (!isOpen && wasOpen) clearTimeout(idleTimer);
    wasOpen = isOpen;
  });
  const unsubscribeAutoLock = subscribeAutoLockMinutes(() => {
    if (!expired()) scheduleIdle();
  });
  const poll = () => !expired() && pollVisibleVault();
  let polling = setInterval(poll, 30000);
  const resume = () => {
    if (expired()) return;
    if (navigator.onLine) resumeSync();
    clearInterval(polling);
    polling = setInterval(poll, 30000);
  };
  const visibility = () => {
    if (document.hidden) flushHiddenVault(expired);
    else resume();
  };

  const show = (event: PageTransitionEvent) => {
    if (event.persisted) run(() => lockVault(false, false));
    else expired();
  };
  window.addEventListener("pointerdown", activity);
  window.addEventListener("keydown", activity);
  window.addEventListener("focus", expired);
  document.addEventListener("visibilitychange", visibility);
  document.addEventListener("freeze", hide);
  window.addEventListener("pagehide", hide);
  window.addEventListener("pageshow", show);
  window.addEventListener("online", resume);
  window.addEventListener("beforeunload", leaving);
  return () => {
    clearTimeout(idleTimer);
    clearInterval(polling);
    unsubscribe();
    unsubscribeAutoLock();
    window.removeEventListener("pointerdown", activity);
    window.removeEventListener("keydown", activity);
    window.removeEventListener("focus", expired);
    document.removeEventListener("visibilitychange", visibility);
    document.removeEventListener("freeze", hide);
    window.removeEventListener("pagehide", hide);
    window.removeEventListener("pageshow", show);
    window.removeEventListener("online", resume);
    window.removeEventListener("beforeunload", leaving);
  };
}

const scope = (state: ReturnType<typeof useVault.getState>) => {
  if (
    state.phase !== "open" ||
    !state.session?.approved ||
    state.approvalRequest ||
    state.pendingKeys ||
    !state.workspaceId
  ) {
    return null;
  }
  const selected = state.workspaces.find((w) => w.id === state.workspaceId);
  if (selected?.keyPending || selected?.revoked) return null;
  return `${state.session.userId}:${state.session.deviceId}:${state.workspaceId}:${selected?.membershipId ?? ""}`;
};
export function subscribeVaultConnection() {
  let activeScope = scope(useVault.getState());
  let close = watchVault();
  const unsubscribe = useVault.subscribe((state) => {
    const nextScope = scope(state);
    if (nextScope === activeScope) return;
    activeScope = nextScope;
    close?.();
    close = watchVault();
  });
  return () => {
    unsubscribe();
    close?.();
  };
}

export function startBrowserRuntime() {
  const cleanup: (() => void)[] = [];
  const stop = () => {
    while (cleanup.length) cleanup.pop()?.();
  };
  try {
    cleanup.push(initPostHogErrorTracking());
    cleanup.push(subscribeBrowserLifecycle());
    cleanup.push(subscribeVaultConnection());
    cleanup.push(subscribeDeviceConnection());
    cleanup.push(startPwaInstallTracking());
    if (import.meta.env.PROD) cleanup.push(registerServiceWorker(report));
    initializeBrowserApp();
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}
