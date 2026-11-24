import { useEffect, useState } from "react";
import {
  initialize,
  lockVault,
  report,
  pollSync,
  resumeSync,
  useVault,
  watchVault,
} from "../application/vault.client";
import { reportFrontendException } from "../application/error-tracking.client";
import { readAutoLockMinutes, subscribeAutoLockMinutes } from "./auto-lock";
import { run } from "./use-async-action";
export function registerServiceWorker(onError: (cause: unknown) => void) {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((cause: unknown) => {
    reportFrontendException(cause, {
      category: "service_worker",
      operation: "sw_register",
      errorCode: "SW_REGISTER_FAILED",
    });
    onError(cause);
  });
}
export function useAppLifecycle(onLocked: () => void) {
  useEffect(() => {
    run(initialize);
    if (import.meta.env.PROD) registerServiceWorker(report);
  }, []);
  useVaultConnection();
  useEffect(() => {
    window.addEventListener("veylo:locked", onLocked);
    return () => window.removeEventListener("veylo:locked", onLocked);
  }, [onLocked]);
  useEffect(() => {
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
    const activity = () => {
      if (!expired()) resetIdleDeadline();
    };
    const unsubscribe = useVault.subscribe((state, previous) => {
      if (state.phase === "open" && previous.phase !== "open") resetIdleDeadline();
    });
    const unsubscribeAutoLock = subscribeAutoLockMinutes(() => {
      if (!expired()) scheduleIdle();
    });
    const poll = () => {
      if (document.hidden || expired() || !navigator.onLine) return;
      const { phase, bundle, session } = useVault.getState();
      if (session?.approved === false) return;
      if (phase === "locked" && bundle) return;
      pollSync();
    };
    let polling = setInterval(poll, 30000);
    const resume = () => {
      if (expired()) return;
      if (navigator.onLine) resumeSync();
      clearInterval(polling);
      polling = setInterval(poll, 30000);
    };
    const visibility = () => {
      if (document.hidden) expired();
      else resume();
    };
    const leaving = (event: BeforeUnloadEvent) => {
      if (!useVault.getState().unsaved) return;
      event.preventDefault();
    };
    // Lock only this tab on pagehide/BFCache restore so reloading/closing a background tab never locks another open tab.
    const hide = () => run(() => lockVault(false, false));
    const show = (event: PageTransitionEvent) => {
      if (event.persisted) run(() => lockVault(false, false));
      else expired();
    };
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    window.addEventListener("focus", expired);
    document.addEventListener("visibilitychange", visibility);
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
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", show);
      window.removeEventListener("online", resume);
      window.removeEventListener("beforeunload", leaving);
    };
  }, []);
}
function useVaultConnection() {
  useEffect(() => {
    const scope = (state: ReturnType<typeof useVault.getState>) =>
      state.phase === "open" && state.session?.approved && !state.pendingKeys && state.workspaceId
        ? `${state.session.userId}:${state.session.deviceId}:${state.workspaceId}`
        : null;
    let close = watchVault();
    const unsubscribe = useVault.subscribe((state, previous) => {
      if (scope(state) === scope(previous)) return;
      close?.();
      close = watchVault();
    });
    return () => {
      unsubscribe();
      close?.();
    };
  }, []);
}
export function useTheme() {
  const [dark, setDark] = useState(() => localStorage.getItem("veylo-theme") === "dark");
  useEffect(() => {
    document.documentElement.dataset.mode = dark ? "dark" : "light";
    localStorage.setItem("veylo-theme", dark ? "dark" : "light");
  }, [dark]);
  return { dark, toggleDark: () => setDark((current) => !current) };
}
