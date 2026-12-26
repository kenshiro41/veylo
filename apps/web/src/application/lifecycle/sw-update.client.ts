import {
  announceClientReady,
  hasUnsavedChanges,
  queryWorkerGen,
  type RegistrationState,
  replyClientQuery,
  type ResolvedServiceWorkerOptions,
  resolveServiceWorkerOptions,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
  type ServiceWorkerUpdateOptions,
  useAppUpdate,
} from "@/application/lifecycle/sw-update-helpers.client";
import {
  nextStateOnControllerSwitch,
  nextStateOnSaveSettled,
  nextStateOnWaiting,
  shouldAutoAlignController,
} from "@/application/lifecycle/sw-update-model";

export type { ServiceWorkerUpdateOptions } from "@/application/lifecycle/sw-update-helpers.client";
export { useAppUpdate };
export type { AppUpdateState } from "@/application/lifecycle/sw-update-model";

interface ActiveController {
  apply: () => Promise<boolean>;
  check: () => Promise<void>;
  dispose: () => void;
}
let activeController: ActiveController | null = null;

class ServiceWorkerUpdateManager implements ActiveController {
  private registrationState: RegistrationState = { kind: "retryable" };
  private disposed = false;
  private pendingReload = false;
  private baselineEditSequence = 0;
  private activationTimer: ReturnType<typeof setTimeout> | undefined;
  private lastCheckAt: number | null = null;
  private trackedWorkers = new WeakSet<ServiceWorkerLike>();
  private cleanupFns: (() => void)[] = [];

  constructor(private deps: ResolvedServiceWorkerOptions) {
    this.start();
  }
  private isDisposed = () => this.disposed;
  private get registration(): ServiceWorkerRegistrationLike | null {
    return this.registrationState.kind === "registered"
      ? this.registrationState.registration
      : null;
  }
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
  private announceReady = () => announceClientReady(this.deps.sw?.controller, this.docGen);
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
  private onMessage = (event: Event) => replyClientQuery(event, this.docGen);
  private onRegistrationReady(reg: ServiceWorkerRegistrationLike) {
    if (this.isDisposed()) return;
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
  private async executeRegister(sw: ServiceWorkerContainerLike, notifyRegisterError: boolean) {
    try {
      const reg = await sw.register("/sw.js", { updateViaCache: "none" });
      if (this.isDisposed()) return;
      if (!reg) {
        this.registrationState = { kind: "unsupported" };
        return;
      }
      this.registrationState = { kind: "registered", registration: reg };
      this.lastCheckAt = this.deps.now();
      this.onRegistrationReady(reg);
    } catch (cause) {
      if (this.isDisposed()) return;
      this.registrationState = { kind: "retryable" };
      if (!notifyRegisterError) {
        if (this.deps.isOnline()) this.reportFailure(cause);
        return;
      }
      this.deps.reportError(cause, {
        category: "service_worker",
        operation: "sw_register",
        errorCode: "SW_REGISTER_FAILED",
      });
      this.deps.onRegisterError?.(cause);
    }
  }
  private registerSw(sw: ServiceWorkerContainerLike, notifyRegisterError: boolean): Promise<void> {
    if (this.isDisposed()) return Promise.resolve();
    const state = this.registrationState;
    if (state.kind === "registered" || state.kind === "unsupported") return Promise.resolve();
    if (state.kind === "registering") return state.promise;
    let resolveDone: (() => void) | undefined;
    const promise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    this.registrationState = { kind: "registering", promise };
    this.executeRegister(sw, notifyRegisterError)
      .catch(this.reportFailure)
      .finally(() => resolveDone?.());
    return promise;
  }
  private scheduleCheck(force: boolean) {
    if (this.isDisposed() || !this.deps.isOnline()) return;
    if (
      this.registrationState.kind === "unsupported" ||
      this.registrationState.kind === "registering"
    ) {
      return;
    }
    const now = this.deps.now();
    if (
      !force &&
      this.lastCheckAt !== null &&
      now - this.lastCheckAt < this.deps.updateThrottleMs
    ) {
      return;
    }
    this.lastCheckAt = now;
    if (this.registrationState.kind === "retryable") {
      const sw = this.deps.sw;
      if (!sw) return;
      this.registerSw(sw, false).catch(this.reportFailure);
      return;
    }
    this.registrationState.registration.update().catch((error: unknown) => {
      if (this.deps.isOnline() && !this.isDisposed()) this.reportFailure(error);
    });
  }
  private start() {
    const sw = this.deps.sw;
    if (!sw) {
      this.registrationState = { kind: "unsupported" };
      return;
    }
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
    if (this.registrationState.kind === "unsupported") return;
    if (this.registrationState.kind === "registering") {
      await this.registrationState.promise;
      return;
    }
    if (this.registrationState.kind === "retryable") {
      const sw = this.deps.sw;
      if (!sw) return;
      this.lastCheckAt = this.deps.now();
      await this.registerSw(sw, false);
      return;
    }
    try {
      this.lastCheckAt = this.deps.now();
      await this.registrationState.registration.update();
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
  const manager = new ServiceWorkerUpdateManager(resolveServiceWorkerOptions(options));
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
