import { useSyncExternalStore } from "react";
import {
  isIosSafariUserAgent,
  isStandaloneDisplayMode,
  type PwaInstallState,
  resolveInstallState,
} from "@/application/lifecycle/pwa-install-model";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

const listeners = new Set<() => void>();
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let trackingActive = false;

function emit() {
  for (const listener of listeners) listener();
}

function isBeforeInstallPromptEvent(event: Event): event is BeforeInstallPromptEvent {
  return "prompt" in event && typeof event.prompt === "function" && "userChoice" in event;
}

function readStandalone(): boolean {
  if (typeof window === "undefined") return false;
  const matchMediaStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  const navStandalone: unknown = Reflect.get(navigator, "standalone");
  return isStandaloneDisplayMode({
    matchMediaStandalone,
    navigatorStandalone: navStandalone === true,
  });
}

function readSnapshot(): PwaInstallState {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unavailable";
  return resolveInstallState({
    standalone: readStandalone(),
    hasPrompt: deferredPrompt !== null,
    iosSafari: isIosSafariUserAgent(navigator.userAgent, navigator.maxTouchPoints),
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Track beforeinstallprompt, appinstalled, and standalone display-mode changes without nagging. */
export function startPwaInstallTracking(): () => void {
  if (typeof window === "undefined") return () => {};
  trackingActive = true;
  const onBeforeInstallPrompt = (event: Event) => {
    if (!isBeforeInstallPromptEvent(event)) return;
    event.preventDefault();
    deferredPrompt = event;
    emit();
  };
  const onAppInstalled = () => {
    deferredPrompt = null;
    emit();
  };
  const media =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(display-mode: standalone)")
      : null;
  const onDisplayModeChange = () => emit();
  window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
  window.addEventListener("appinstalled", onAppInstalled);
  media?.addEventListener("change", onDisplayModeChange);
  emit();
  return () => {
    trackingActive = false;
    deferredPrompt = null;
    window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.removeEventListener("appinstalled", onAppInstalled);
    media?.removeEventListener("change", onDisplayModeChange);
  };
}

function restoreDeferredPrompt(promptEvent: BeforeInstallPromptEvent) {
  if (!trackingActive || deferredPrompt !== null) return;
  deferredPrompt = promptEvent;
  emit();
}

/** Invoke the stored browser install prompt when supported. */
export async function promptPwaInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const promptEvent = deferredPrompt;
  if (!trackingActive || !promptEvent) return "unavailable";
  deferredPrompt = null;
  emit();
  let promptShown = false;
  try {
    await promptEvent.prompt();
    promptShown = true;
    const choice = await promptEvent.userChoice;
    return choice.outcome;
  } catch (error) {
    const errorName = error instanceof Error ? error.name : undefined;
    if (!promptShown && errorName !== "InvalidStateError") {
      restoreDeferredPrompt(promptEvent);
    }
    return "unavailable";
  }
}

export function usePwaInstall(): PwaInstallState {
  return useSyncExternalStore(subscribe, readSnapshot, () => "unavailable");
}
