import {
  announceClientReady,
  bindUpdateLifecycleListeners,
  buildDeferredUpdateState,
  flushOpenVaultForUpdate,
  formatInstallRedundantError,
  hasReachedInstalled,
  hasUnsavedChanges,
  parseInstallErrorReason,
  queryWorkerGen,
  type RegistrationState,
  replyClientQuery,
  resolveRetryStateWithoutPendingWorker,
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
  private lastInstallFailureReason: string | null = null;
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
      const reason = this.lastInstallFailureReason;
      this.lastInstallFailureReason = null;
      this.reportFailure(formatInstallRedundantError(reason));
      useAppUpdate.setState({ status: "failed", dismissed: false });
      return;
    }
    this.lastInstallFailureReason = null;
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
    this.lastInstallFailureReason = null;
    let reachedInstalled = hasReachedInstalled(worker.state);
    const onStateChange = () => {
      if (this.isDisposed()) return worker.removeEventListener("statechange", onStateChange);
      if (hasReachedInstalled(worker.state)) {
        reachedInstalled = true;
        this.lastInstallFailureReason = null;
        if (
          worker.state === "installed" &&
          (this.deps.sw?.controller || this.registration?.waiting === worker)
        ) {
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
    useAppUpdate.setState(
      buildDeferredUpdateState(
        controllerSwitched,
        targetGeneration,
        this.deps.vault.getState().saveFailed,
      ),
    );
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
    replyClientQuery(event, this.docGen);
    const reason = parseInstallErrorReason(event);
    if (reason) this.lastInstallFailureReason = reason;
  };
  private onRegistrationReady(reg: ServiceWorkerRegistrationLike) {
    if (this.isDisposed()) return;
    this.announceReady();
    const onUpdateFound = () => {
      if (reg.installing) this.trackInstalling(reg.installing);
    };
    reg.addEventListener("updatefound", onUpdateFound);
    this.cleanupFns.push(() => reg.removeEventListener("updatefound", onUpdateFound));
    if (reg.installing) this.trackInstalling(reg.installing);
    if (reg.waiting && (this.deps.sw?.controller || reg.active)) {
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
    const state = this.registrationState;
    if (this.isDisposed() || !this.deps.isOnline()) return;
    if (state.kind === "unsupported" || state.kind === "registering") return;
    const now = this.deps.now();
    if (
      !force &&
      this.lastCheckAt !== null &&
      now - this.lastCheckAt < this.deps.updateThrottleMs
    ) {
      return;
    }
    this.lastCheckAt = now;
    if (state.kind === "retryable") {
      if (this.deps.sw) this.registerSw(this.deps.sw, false).catch(this.reportFailure);
      return;
    }
    state.registration.update().catch((error: unknown) => {
      if (this.deps.isOnline() && !this.isDisposed()) this.reportFailure(error);
    });
  }
  private start() {
    const sw = this.deps.sw;
    if (!sw) {
      this.registrationState = { kind: "unsupported" };
      return;
    }
    this.cleanupFns.push(
      bindUpdateLifecycleListeners(sw, this.deps.vault, {
        onMessage: this.onMessage,
        onControllerChange: this.onControllerChange,
        onOnline: () => this.scheduleCheck(true),
        onVisible: () => {
          this.announceReady();
          this.scheduleCheck(false);
        },
        onPreloadError: () => this.scheduleCheck(true),
        onVaultChange: () => {
          const current = useAppUpdate.getState();
          const next = nextStateOnSaveSettled(current, this.deps.vault.getState());
          if (next !== current) useAppUpdate.setState(next);
        },
      }),
    );
    this.registerSw(sw, true).catch(this.reportFailure);
  }
  apply = async (): Promise<boolean> => {
    const state = useAppUpdate.getState();
    if (state.status !== "available") return false;
    const { vault, storage } = this.deps;
    const flushed = await flushOpenVaultForUpdate(vault, storage);
    if (this.isDisposed()) return false;
    if (!flushed.ok) {
      this.deferUpdate(state.controllerSwitched, state.targetGeneration);
      return false;
    }
    this.baselineEditSequence = flushed.baselineEditSequence;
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
    const state = this.registrationState;
    if (state.kind === "unsupported") return;
    if (state.kind === "registering") return state.promise;
    if (state.kind === "retryable") {
      if (!this.deps.sw) return;
      this.lastCheckAt = this.deps.now();
      return this.registerSw(this.deps.sw, false);
    }
    try {
      this.lastCheckAt = this.deps.now();
      await state.registration.update();
      if (this.isDisposed()) return;
      const reg = this.registration;
      if (reg?.installing) return this.trackInstalling(reg.installing);
      const waiting = this.currentWaiting();
      if (waiting && (this.deps.sw?.controller || reg?.active)) {
        await this.handleWaitingWorker(waiting);
        return;
      }
      const current = useAppUpdate.getState();
      if (current.status !== "failed") return;
      const next = await resolveRetryStateWithoutPendingWorker({
        activeWorker: this.deps.sw?.controller ?? reg?.active ?? null,
        docGen: this.docGen,
        messageTimeoutMs: this.deps.messageTimeoutMs,
        current,
      });
      if (next && !this.isDisposed() && useAppUpdate.getState().status === "failed") {
        useAppUpdate.setState(next);
      }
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
