import {
  hasUnsavedChanges,
  queryWorkerGen,
  readDocumentGeneration,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
  type ServiceWorkerUpdateOptions,
  useAppUpdate,
  wrapBrowserServiceWorker,
} from "@/application/lifecycle/sw-update-helpers.client";
import {
  nextStateOnControllerSwitch,
  nextStateOnSaveSettled,
  nextStateOnWaiting,
  shouldAutoAlignController,
} from "@/application/lifecycle/sw-update-model";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { runtime } from "@/application/vault-runtime.client";
import { useVault } from "@/application/vault-state.client";
import { lockVault } from "@/application/vault.client";

export type { ServiceWorkerUpdateOptions } from "@/application/lifecycle/sw-update-helpers.client";
export { useAppUpdate };
export type { AppUpdateState } from "@/application/lifecycle/sw-update-model";

interface ActiveController {
  apply: () => Promise<boolean>;
  check: () => Promise<void>;
  dispose: () => void;
}
let activeController: ActiveController | null = null;

function resolveOptions(options: ServiceWorkerUpdateOptions) {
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
type ResolvedOptions = ReturnType<typeof resolveOptions>;

class ServiceWorkerUpdateManager implements ActiveController {
  private registration: ServiceWorkerRegistrationLike | null = null;
  private disposed = false;
  private pendingReload = false;
  private baselineEditSequence = 0;
  private activationTimer: ReturnType<typeof setTimeout> | undefined;
  private lastCheckAt = 0;
  private trackedWorkers = new WeakSet<ServiceWorkerLike>();
  private cleanupFns: (() => void)[] = [];

  constructor(private deps: ResolvedOptions) {
    this.start();
  }
  private isDisposed = () => this.disposed;
  private currentWaiting = () => this.registration?.waiting ?? null;
  private get docGen() {
    return this.deps.getDocumentGeneration();
  }
  private reportFailure = (cause: unknown) => {
    this.deps.reportError(cause, {
      category: "service_worker",
      operation: "sw_update",
      errorCode: "SW_UPDATE_FAILED",
    });
  };
  private clearActivationTimer() {
    clearTimeout(this.activationTimer);
    this.activationTimer = undefined;
  }
  private announceReady() {
    const controller = this.deps.sw?.controller;
    if (!controller) return;
    try {
      controller.postMessage({ type: "VEYLO_SW_CLIENT_READY", generation: this.docGen }, []);
    } catch {
      // Ignore transient detachment during navigation.
    }
  }
  private async handleWaitingWorker(waiting: ServiceWorkerLike) {
    if (this.isDisposed()) return;
    const waitingGen = await queryWorkerGen(waiting, this.deps.messageTimeoutMs);
    if (this.isDisposed() || this.currentWaiting() !== waiting) return;
    const controllerGen = await queryWorkerGen(
      this.deps.sw?.controller,
      this.deps.messageTimeoutMs,
    );
    if (this.isDisposed() || this.currentWaiting() !== waiting) return;
    if (
      shouldAutoAlignController({
        documentGeneration: this.docGen,
        controllerGeneration: controllerGen,
        waitingGeneration: waitingGen,
      })
    ) {
      waiting.postMessage({ type: "VEYLO_SW_ACTIVATE", expectedGeneration: waitingGen }, []);
      return;
    }
    useAppUpdate.setState(nextStateOnWaiting(useAppUpdate.getState(), waitingGen));
  }
  private async handleRedundant(reachedInstalled: boolean) {
    if (this.isDisposed()) return;
    const reg = this.registration;
    if (reg?.installing) return this.trackInstalling(reg.installing);
    if (reg?.waiting) return this.handleWaitingWorker(reg.waiting);
    if (!reachedInstalled) {
      if (!this.deps.isOnline()) return;
      this.reportFailure(new Error("SW_INSTALL_REDUNDANT"));
      useAppUpdate.setState({ status: "failed", dismissed: false });
      return;
    }
    const controllerGen = await queryWorkerGen(
      this.deps.sw?.controller,
      this.deps.messageTimeoutMs,
    );
    if (!this.isDisposed() && this.docGen && controllerGen === this.docGen) {
      useAppUpdate.setState({ status: "idle" });
    }
  }
  private trackInstalling(worker: ServiceWorkerLike) {
    if (this.trackedWorkers.has(worker)) return;
    this.trackedWorkers.add(worker);
    let reachedInstalled = worker.state === "installed" || worker.state === "activated";
    const onStateChange = () => {
      if (this.isDisposed()) return worker.removeEventListener("statechange", onStateChange);
      if (worker.state === "installed") {
        reachedInstalled = true;
        if (this.deps.sw?.controller) {
          this.handleWaitingWorker(worker).catch(this.reportFailure);
        }
      } else if (worker.state === "redundant") {
        worker.removeEventListener("statechange", onStateChange);
        this.handleRedundant(reachedInstalled).catch(this.reportFailure);
      }
    };
    worker.addEventListener("statechange", onStateChange);
    this.cleanupFns.push(() => worker.removeEventListener("statechange", onStateChange));
  }
  private deferUpdate(controllerSwitched: boolean, targetGeneration: string | null) {
    useAppUpdate.setState({
      status: "available",
      targetGeneration,
      controllerSwitched,
      dismissed: false,
      deferredReason: this.deps.vault.getState().saveFailed ? "save-failed" : "unsaved",
    });
  }
  private async safeFinalizeReload(targetGeneration: string | null): Promise<boolean> {
    if (this.isDisposed()) return false;
    if (
      hasUnsavedChanges(this.deps.vault, this.deps.storage) ||
      this.deps.storage.editSequence !== this.baselineEditSequence
    ) {
      this.deferUpdate(true, targetGeneration);
      return false;
    }
    if (this.deps.vault.getState().phase === "open") {
      try {
        await this.deps.lockForReload();
      } catch (error) {
        this.reportFailure(error);
        this.deferUpdate(true, targetGeneration);
        return false;
      }
    }
    if (this.isDisposed()) return false;
    this.deps.reload();
    return true;
  }
  private async handleExternalControllerChange() {
    const controllerGen = await queryWorkerGen(
      this.deps.sw?.controller,
      this.deps.messageTimeoutMs,
    );
    if (this.isDisposed()) return;
    useAppUpdate.setState(
      nextStateOnControllerSwitch(useAppUpdate.getState(), {
        documentGeneration: this.docGen,
        controllerGeneration: controllerGen,
      }),
    );
  }
  private onControllerChange = () => {
    if (this.isDisposed()) return;
    this.announceReady();
    if (!this.pendingReload) {
      this.handleExternalControllerChange().catch(this.reportFailure);
      return;
    }
    this.pendingReload = false;
    this.clearActivationTimer();
    const state = useAppUpdate.getState();
    const target = state.status === "applying" ? state.targetGeneration : null;
    this.safeFinalizeReload(target).catch(this.reportFailure);
  };
  private onMessage = (event: Event) => {
    if (!(event instanceof MessageEvent)) return;
    const data: unknown = event.data;
    if (typeof data !== "object" || data === null || !("type" in data)) return;
    if (data.type !== "VEYLO_SW_QUERY_CLIENT") return;
    event.ports.at(0)?.postMessage({ type: "VEYLO_SW_CLIENT_INFO", generation: this.docGen });
  };
  private onRegistrationReady(reg: ServiceWorkerRegistrationLike) {
    if (this.isDisposed()) return;
    this.registration = reg;
    this.announceReady();
    const onUpdateFound = () => {
      if (reg.installing) this.trackInstalling(reg.installing);
    };
    reg.addEventListener("updatefound", onUpdateFound);
    this.cleanupFns.push(() => reg.removeEventListener("updatefound", onUpdateFound));
    if (reg.installing) this.trackInstalling(reg.installing);
    if (reg.waiting && this.deps.sw?.controller) {
      this.handleWaitingWorker(reg.waiting).catch(this.reportFailure);
    }
  }
  private async registerSw(sw: ServiceWorkerContainerLike, notifyRegisterError: boolean) {
    try {
      const reg = await sw.register("/sw.js", { updateViaCache: "none" });
      if (!reg) return;
      this.lastCheckAt = this.deps.now();
      this.onRegistrationReady(reg);
    } catch (cause) {
      if (!notifyRegisterError) return this.reportFailure(cause);
      this.deps.reportError(cause, {
        category: "service_worker",
        operation: "sw_register",
        errorCode: "SW_REGISTER_FAILED",
      });
      this.deps.onRegisterError?.(cause);
    }
  }
  private scheduleCheck(force: boolean) {
    if (this.isDisposed() || !this.deps.isOnline() || !this.registration) return;
    const now = this.deps.now();
    if (!force && now - this.lastCheckAt < this.deps.updateThrottleMs) return;
    this.lastCheckAt = now;
    this.registration.update().catch((error: unknown) => {
      if (this.deps.isOnline() && !this.isDisposed()) this.reportFailure(error);
    });
  }
  private start() {
    const sw = this.deps.sw;
    if (!sw) return;
    if (typeof sw.addEventListener === "function") {
      sw.addEventListener("message", this.onMessage);
      sw.addEventListener("controllerchange", this.onControllerChange);
      this.cleanupFns.push(() => {
        sw.removeEventListener?.("message", this.onMessage);
        sw.removeEventListener?.("controllerchange", this.onControllerChange);
      });
    }
    const onOnline = () => this.scheduleCheck(true);
    const onVisibility = () => {
      if (document.hidden) return;
      this.announceReady();
      this.scheduleCheck(false);
    };
    const onPreloadError = () => this.scheduleCheck(true);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("vite:preloadError", onPreloadError);
    const unsubVault = this.deps.vault.subscribe(() => {
      const current = useAppUpdate.getState();
      const next = nextStateOnSaveSettled(current, this.deps.vault.getState());
      if (next !== current) useAppUpdate.setState(next);
    });
    this.cleanupFns.push(() => {
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("vite:preloadError", onPreloadError);
      unsubVault();
    });
    this.registerSw(sw, true).catch(this.reportFailure);
  }
  apply = async (): Promise<boolean> => {
    const state = useAppUpdate.getState();
    if (state.status !== "available") return false;
    const { vault, storage } = this.deps;
    if (vault.getState().phase === "open") {
      window.dispatchEvent(new Event("veylo:flush"));
      const seqAfterFlush = storage.editSequence;
      await storage.drainStorageWork();
      if (this.isDisposed()) return false;
      if (hasUnsavedChanges(vault, storage) || storage.editSequence !== seqAfterFlush) {
        this.deferUpdate(state.controllerSwitched, state.targetGeneration);
        return false;
      }
      this.baselineEditSequence = seqAfterFlush;
    } else {
      this.baselineEditSequence = storage.editSequence;
    }
    useAppUpdate.setState({
      status: "applying",
      targetGeneration: state.targetGeneration,
      controllerSwitched: state.controllerSwitched,
    });
    const waiting = this.currentWaiting();
    if (state.controllerSwitched || !waiting) {
      return this.safeFinalizeReload(state.targetGeneration);
    }
    const waitingGen =
      (await queryWorkerGen(waiting, this.deps.messageTimeoutMs)) ?? state.targetGeneration;
    if (this.isDisposed()) return false;
    if (hasUnsavedChanges(vault, storage) || storage.editSequence !== this.baselineEditSequence) {
      this.deferUpdate(false, waitingGen);
      return false;
    }
    this.pendingReload = true;
    this.clearActivationTimer();
    this.activationTimer = setTimeout(() => {
      if (!this.pendingReload || this.isDisposed()) return;
      this.pendingReload = false;
      this.reportFailure(new Error("SW_ACTIVATE_TIMEOUT"));
      useAppUpdate.setState({ status: "failed", dismissed: false });
    }, this.deps.activationTimeoutMs);
    waiting.postMessage({ type: "VEYLO_SW_ACTIVATE", expectedGeneration: waitingGen }, []);
    return true;
  };
  check = async (): Promise<void> => {
    if (this.isDisposed() || !this.deps.isOnline()) return;
    if (!this.registration) return this.deps.sw ? this.registerSw(this.deps.sw, false) : undefined;
    try {
      this.lastCheckAt = this.deps.now();
      await this.registration.update();
      const waiting = this.currentWaiting();
      if (waiting && this.deps.sw?.controller) await this.handleWaitingWorker(waiting);
    } catch (error) {
      this.reportFailure(error);
    }
  };
  dispose = () => {
    this.disposed = true;
    this.pendingReload = false;
    this.clearActivationTimer();
    while (this.cleanupFns.length) this.cleanupFns.pop()?.();
  };
}

export function startServiceWorkerUpdates(options: ServiceWorkerUpdateOptions = {}): () => void {
  const manager = new ServiceWorkerUpdateManager(resolveOptions(options));
  activeController = manager;
  return () => {
    manager.dispose();
    if (activeController === manager) activeController = null;
  };
}
export const applyAppUpdate = (): Promise<boolean> =>
  activeController ? activeController.apply() : Promise.resolve(false);
export const checkForAppUpdate = (): Promise<void> =>
  activeController ? activeController.check() : Promise.resolve();
export function dismissAppUpdate(): void {
  const current = useAppUpdate.getState();
  if (current.status === "available" || current.status === "failed") {
    useAppUpdate.setState({ ...current, dismissed: true });
  }
}
