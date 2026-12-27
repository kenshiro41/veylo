import { Store, type UseSelectorOptions, useSelector } from "@tanstack/react-store";
import {
  type AppUpdateState,
  isValidGeneration,
  nextStateOnControllerSwitch,
} from "@/application/lifecycle/sw-update-model";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { runtime } from "@/application/vault-runtime.client";
import { useVault } from "@/application/vault-state.client";
import { lockVault } from "@/application/vault.client";

export interface ServiceWorkerLike {
  readonly state: ServiceWorkerState;
  postMessage: (message: unknown, transfer: Transferable[]) => void;
  addEventListener: (type: "statechange", listener: EventListener) => void;
  removeEventListener: (type: "statechange", listener: EventListener) => void;
}
export interface ServiceWorkerRegistrationLike {
  readonly installing: ServiceWorkerLike | null;
  readonly waiting: ServiceWorkerLike | null;
  readonly active: ServiceWorkerLike | null;
  update: () => Promise<unknown>;
  addEventListener: (type: "updatefound", listener: EventListener) => void;
  removeEventListener: (type: "updatefound", listener: EventListener) => void;
}
export interface ServiceWorkerContainerLike {
  readonly controller?: ServiceWorkerLike | null;
  register: (
    url: string,
    options?: RegistrationOptions,
  ) => Promise<ServiceWorkerRegistrationLike | undefined>;
  addEventListener?: (type: "message" | "controllerchange", listener: EventListener) => void;
  removeEventListener?: (type: "message" | "controllerchange", listener: EventListener) => void;
}
export interface UpdateVaultAdapter {
  getState: () => { phase: string; unsaved: number; saveFailed: boolean };
  subscribe: (listener: () => void) => () => void;
}
export interface UpdateStorageAdapter {
  readonly dirtyPages: ReadonlyMap<string, number>;
  readonly hasPendingWrites: boolean;
  readonly editSequence: number;
  drainStorageWork: () => Promise<void>;
}
export interface ServiceWorkerUpdateOptions {
  serviceWorker?: ServiceWorkerContainerLike | null;
  onRegisterError?: (cause: unknown) => void;
  reload?: () => void;
  getDocumentGeneration?: () => string | null;
  isOnline?: () => boolean;
  now?: () => number;
  activationTimeoutMs?: number;
  updateThrottleMs?: number;
  messageTimeoutMs?: number;
  vault?: UpdateVaultAdapter;
  storage?: UpdateStorageAdapter;
  lockForReload?: () => Promise<void>;
  reportError?: typeof reportFrontendException;
}

const appUpdateStore = new Store<AppUpdateState>({ status: "idle" });
function useAppUpdateState<T>(selector: (s: AppUpdateState) => T, opts?: UseSelectorOptions<T>) {
  return useSelector(appUpdateStore, selector, opts);
}
export const useAppUpdate = Object.assign(useAppUpdateState, {
  getState: (): AppUpdateState => appUpdateStore.state,
  setState: (next: AppUpdateState): void => appUpdateStore.setState(() => next),
  reset: (): void => appUpdateStore.setState(() => ({ status: "idle" })),
  subscribe: (listener: (state: AppUpdateState) => void): (() => void) =>
    appUpdateStore.subscribe(listener).unsubscribe,
});

function readDocumentGeneration(): string | null {
  if (typeof document === "undefined") return null;
  const meta = document.querySelector<HTMLMetaElement>('meta[name="veylo-generation"]');
  const value = meta?.content.trim().toLowerCase() ?? null;
  return isValidGeneration(value) ? value : null;
}

function wrapBrowserServiceWorker(sw: ServiceWorkerContainer): ServiceWorkerContainerLike {
  const hasEvents = typeof sw.addEventListener === "function";
  return {
    get controller() {
      return sw.controller;
    },
    register: (url, options) => sw.register(url, options),
    ...(hasEvents
      ? {
          addEventListener: (type, listener) => sw.addEventListener(type, listener),
          removeEventListener: (type, listener) => sw.removeEventListener(type, listener),
        }
      : {}),
  };
}

export function announceClientReady(
  controller: ServiceWorkerLike | null | undefined,
  generation: string | null,
) {
  if (!controller) return;
  try {
    controller.postMessage({ type: "VEYLO_SW_CLIENT_READY", generation }, []);
  } catch {
    // Ignore transient detachment during navigation.
  }
}

export function replyClientQuery(event: Event, generation: string | null) {
  if (!(event instanceof MessageEvent)) return;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || !("type" in data)) return;
  if (data.type !== "VEYLO_SW_QUERY_CLIENT") return;
  event.ports.at(0)?.postMessage({ type: "VEYLO_SW_CLIENT_INFO", generation });
}

const INSTALL_ERROR_REASON_PATTERN = /^[A-Za-z0-9_:/.-]{1,120}$/u;

export function parseInstallErrorReason(event: Event): string | null {
  if (!(event instanceof MessageEvent)) return null;
  const data: unknown = event.data;
  if (typeof data !== "object" || data === null || !("type" in data) || !("reason" in data)) {
    return null;
  }
  if (data.type !== "VEYLO_SW_INSTALL_ERROR" || typeof data.reason !== "string") return null;
  return INSTALL_ERROR_REASON_PATTERN.test(data.reason) ? data.reason : null;
}

export function queryWorkerGen(worker: ServiceWorkerLike | null | undefined, timeoutMs: number) {
  if (!worker || typeof MessageChannel === "undefined") return Promise.resolve<string | null>(null);
  return new Promise<string | null>((resolve) => {
    const channel = new MessageChannel();
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    channel.port1.addEventListener(
      "message",
      (event: Event) => {
        const data: unknown = event instanceof MessageEvent ? event.data : null;
        const gen =
          typeof data === "object" && data !== null && "generation" in data
            ? data.generation
            : null;
        finish(isValidGeneration(gen) ? gen : null);
      },
      { once: true },
    );
    channel.port1.start();
    try {
      worker.postMessage({ type: "VEYLO_SW_GET_INFO" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

export type RegistrationState =
  | { kind: "registering"; promise: Promise<void> }
  | { kind: "registered"; registration: ServiceWorkerRegistrationLike }
  | { kind: "retryable" }
  | { kind: "unsupported" };

export function resolveServiceWorkerOptions(options: ServiceWorkerUpdateOptions) {
  const browser: Partial<Pick<Navigator, "serviceWorker">> = navigator;
  const defaultSw = browser.serviceWorker ? wrapBrowserServiceWorker(browser.serviceWorker) : null;
  return {
    sw: options.serviceWorker !== undefined ? options.serviceWorker : defaultSw,
    onRegisterError: options.onRegisterError,
    reload: options.reload ?? (() => window.location.reload()),
    getDocumentGeneration: options.getDocumentGeneration ?? readDocumentGeneration,
    isOnline: options.isOnline ?? (() => navigator.onLine),
    now: options.now ?? (() => Date.now()),
    activationTimeoutMs: options.activationTimeoutMs ?? 5000,
    updateThrottleMs: options.updateThrottleMs ?? 60_000,
    messageTimeoutMs: options.messageTimeoutMs ?? 300,
    vault: options.vault ?? useVault,
    storage: options.storage ?? runtime,
    lockForReload: options.lockForReload ?? (() => lockVault(false, false)),
    reportError: options.reportError ?? reportFrontendException,
  };
}
export type ResolvedServiceWorkerOptions = ReturnType<typeof resolveServiceWorkerOptions>;

export function hasUnsavedChanges(
  vault: UpdateVaultAdapter,
  storage: UpdateStorageAdapter,
): boolean {
  const s = vault.getState();
  return storage.dirtyPages.size > 0 || s.unsaved > 0 || s.saveFailed || storage.hasPendingWrites;
}

export function hasReachedInstalled(state: ServiceWorkerState): boolean {
  return state === "installed" || state === "activating" || state === "activated";
}

export function formatInstallRedundantError(reason: string | null): Error {
  return new Error(reason ? `SW_INSTALL_REDUNDANT:${reason}` : "SW_INSTALL_REDUNDANT");
}

export async function resolveRetryStateWithoutPendingWorker(params: {
  activeWorker: ServiceWorkerLike | null;
  docGen: string | null;
  messageTimeoutMs: number;
  current: AppUpdateState;
}): Promise<AppUpdateState | null> {
  if (!params.activeWorker) return null;
  const activeGen = await queryWorkerGen(params.activeWorker, params.messageTimeoutMs);
  if (params.docGen && activeGen && activeGen !== params.docGen) {
    return nextStateOnControllerSwitch(params.current, {
      documentGeneration: params.docGen,
      controllerGeneration: activeGen,
    });
  }
  return { status: "idle" };
}

export async function flushOpenVaultForUpdate(
  vault: UpdateVaultAdapter,
  storage: UpdateStorageAdapter,
): Promise<{ ok: true; baselineEditSequence: number } | { ok: false }> {
  if (vault.getState().phase !== "open") {
    return { ok: true, baselineEditSequence: storage.editSequence };
  }
  window.dispatchEvent(new Event("veylo:flush"));
  const seqAfterFlush = storage.editSequence;
  await storage.drainStorageWork();
  if (hasUnsavedChanges(vault, storage) || storage.editSequence !== seqAfterFlush) {
    return { ok: false };
  }
  return { ok: true, baselineEditSequence: seqAfterFlush };
}

export function bindUpdateLifecycleListeners(
  sw: ServiceWorkerContainerLike,
  vault: UpdateVaultAdapter,
  handlers: {
    onMessage: (event: Event) => void;
    onControllerChange: () => void;
    onOnline: () => void;
    onVisible: () => void;
    onPreloadError: () => void;
    onVaultChange: () => void;
  },
): () => void {
  const hasSwEvents = typeof sw.addEventListener === "function";
  if (hasSwEvents) {
    sw.addEventListener?.("message", handlers.onMessage);
    sw.addEventListener?.("controllerchange", handlers.onControllerChange);
  }
  const onVisibility = () => {
    if (!document.hidden) handlers.onVisible();
  };
  window.addEventListener("online", handlers.onOnline);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("vite:preloadError", handlers.onPreloadError);
  const unsubVault = vault.subscribe(handlers.onVaultChange);
  return () => {
    if (hasSwEvents) {
      sw.removeEventListener?.("message", handlers.onMessage);
      sw.removeEventListener?.("controllerchange", handlers.onControllerChange);
    }
    window.removeEventListener("online", handlers.onOnline);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("vite:preloadError", handlers.onPreloadError);
    unsubVault();
  };
}

export function buildDeferredUpdateState(
  controllerSwitched: boolean,
  targetGeneration: string | null,
  saveFailed: boolean,
): AppUpdateState {
  return {
    status: "available",
    targetGeneration,
    controllerSwitched,
    dismissed: false,
    deferredReason: saveFailed ? "save-failed" : "unsaved",
  };
}
