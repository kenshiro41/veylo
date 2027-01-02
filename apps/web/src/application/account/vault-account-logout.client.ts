import { withSessionChange } from "@/application/account/passkeys.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { errorMessage } from "@/application/vault-error.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError, api } from "@veylo/api-client";
import {
  deleteAccountStore,
  readAccountRegistry,
  removeAccountRecord,
  setActiveAccount,
  setPendingLogout,
} from "@veylo/storage";

type Dependencies = {
  documents: Pick<PageSession, "clearPages">;
  sync: Pick<VaultSync, "resetSyncQueue">;
  transition: Pick<
    VaultTransitions,
    "acquireEditor" | "releaseEditor" | "retainEditor" | "runLifecycleTransition" | "runTeardown"
  >;
};

const set = useVault.setState;
const LOGOUT_OFFLINE_ERROR =
  "ログアウトを完了できませんでした。オンラインに戻ってから再試行してください";
const UNSAVED_LOGOUT_ERROR =
  "この端末に保存できていない変更があります。保存を再試行してからログアウトしてください";

function hasLocalOnlyAccount() {
  return readAccountRegistry().accounts.some((entry) => entry.kind === "local");
}

function emptyVaultState(hasLocalVault: boolean) {
  return {
    phase: "setup" as const,
    bundle: undefined,
    pendingKeys: undefined,
    accountId: undefined,
    accountDisplayName: undefined,
    accountAvatarUrl: undefined,
    profileSyncStatus: undefined,
    accountKind: undefined,
    deviceFingerprint: undefined,
    deviceRevoked: false,
    session: null,
    approvalRequest: undefined,
    approvalNotice: undefined,
    revocationRotation: undefined,
    items: [],
    uncachedPages: new Set<string>(),
    selected: null,
    pending: 0,
    unsaved: 0,
    saveFailed: false,
    conflicts: 0,
    workspaces: [],
    workspaceId: null,
    syncStatus: "この端末に保存",
    pendingLogout: false,
    hasLocalVault,
    error: "",
  };
}

export class VaultAccountLogout {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
    private clearPendingPasskey: () => void,
  ) {}

  private async drainWrites() {
    if (useVault.getState().phase === "open") window.dispatchEvent(new Event("veylo:flush"));
    if (this.runtime.hasPendingWrites) await this.runtime.drainStorageWork();
  }

  private async flushAndAssertSaved() {
    await this.drainWrites();
    if (this.runtime.dirtyPages.size > 0 || useVault.getState().saveFailed) {
      throw new Error(UNSAVED_LOGOUT_ERROR);
    }
  }

  private clearSocketsAndKeys() {
    this.runtime.generation++;
    this.runtime.sessionGeneration++;
    this.clearPendingPasskey();
    this.actions.sync.resetSyncQueue();
    this.runtime.approvalCheck = undefined;
    this.runtime.stopWatching?.();
    this.runtime.stopWatching = undefined;
    this.runtime.socket?.close();
    this.runtime.socket = undefined;
    this.runtime.stopWatchingDevices?.();
    this.runtime.stopWatchingDevices = undefined;
    this.runtime.deviceSocket?.close();
    this.runtime.deviceSocket = undefined;
    this.runtime.ignoringDeviceExpiry = false;
    this.runtime.selfRevokedPending = false;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions.documents.clearPages();
  }

  private setLockedState(pendingLogout: boolean) {
    const state = useVault.getState();
    set({
      phase: state.bundle || state.pendingKeys ? "locked" : "setup",
      session: null,
      accountDisplayName: undefined,
      accountAvatarUrl: undefined,
      profileSyncStatus: undefined,
      items: [],
      uncachedPages: new Set(),
      selected: null,
      conflicts: 0,
      workspaces: [],
      workspaceId: null,
      approvalRequest: undefined,
      approvalNotice: undefined,
      revocationRotation: undefined,
      syncStatus: "この端末に保存",
      pendingLogout,
      error: "",
    });
    window.dispatchEvent(new Event("veylo:locked"));
  }

  private teardown(keepEditor: boolean, applyState: () => void) {
    this.runtime.lockGeneration++;
    const epoch = this.runtime.lockGeneration;
    if (useVault.getState().phase === "open") window.dispatchEvent(new Event("veylo:flush"));
    return this.actions.transition.runTeardown(() => {
      this.clearSocketsAndKeys();
      applyState();
      if (keepEditor) {
        this.actions.transition.retainEditor(epoch);
        return;
      }
      return this.actions.transition.releaseEditor();
    });
  }

  private teardownToLocked(pendingLogout: boolean) {
    return this.teardown(false, () => this.setLockedState(pendingLogout));
  }

  private teardownToSetup() {
    return this.teardown(false, () => {
      this.runtime.closeStore();
      set(emptyVaultState(hasLocalOnlyAccount()));
      window.dispatchEvent(new Event("veylo:locked"));
    });
  }

  private resolveLogoutAccountId(
    registry: ReturnType<typeof readAccountRegistry>,
    state: ReturnType<typeof useVault.getState>,
  ) {
    return (
      this.runtime.accountId ??
      state.accountId ??
      state.session?.userId ??
      registry.pendingLogoutAccountId ??
      registry.activeAccountId ??
      undefined
    );
  }

  private isCloudLogoutTarget(
    registry: ReturnType<typeof readAccountRegistry>,
    state: ReturnType<typeof useVault.getState>,
    accountId: string | undefined,
  ) {
    const record = accountId
      ? registry.accounts.find((entry) => entry.id === accountId)
      : undefined;
    if (state.session || record?.kind === "cloud" || state.accountKind === "cloud") return true;
    if (state.pendingKeys) return true;
    return Boolean(accountId && registry.pendingLogoutAccountId === accountId);
  }

  private resolveLogoutTarget() {
    const registry = readAccountRegistry();
    const state = useVault.getState();
    const accountId = this.resolveLogoutAccountId(registry, state);
    const isCloud = this.isCloudLogoutTarget(registry, state, accountId);
    const needsServerLogout =
      Boolean(state.session) || (isCloud && !this.runtime.serverSessionConfirmedEnded);
    return { accountId, needsServerLogout };
  }

  private async attemptBestEffortServerLogout(needsServerLogout: boolean) {
    if (!needsServerLogout) return false;
    try {
      if (!navigator.onLine) throw new TypeError("offline");
      await api.v1.logout();
      this.runtime.serverSessionConfirmedEnded = true;
      return false;
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        this.runtime.serverSessionConfirmedEnded = true;
        return false;
      }
      return true;
    }
  }

  private async callServerLogout() {
    if (!navigator.onLine) {
      this.runtime.retryInitialization = true;
      set({ error: LOGOUT_OFFLINE_ERROR });
      throw new TypeError(LOGOUT_OFFLINE_ERROR);
    }
    try {
      await api.v1.logout();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
      this.runtime.retryInitialization = true;
      set({ error: errorMessage(error) });
      throw error;
    }
  }

  logout = async () => {
    await this.runtime.initializing;
    await this.flushAndAssertSaved();
    await withSessionChange(async () => {
      await this.flushAndAssertSaved();
      const { accountId, needsServerLogout } = this.resolveLogoutTarget();
      if (needsServerLogout && accountId) setPendingLogout(accountId);
      this.runtime.lockChannel?.postMessage({ type: "logout-start", accountId });
      await this.teardownToLocked(needsServerLogout);
      await this.runtime.syncDone?.catch(() => {});
      if (needsServerLogout) await this.callServerLogout();
      this.runtime.serverSessionConfirmedEnded = true;
      setPendingLogout(null);
      setActiveAccount(null);
      await this.teardownToSetup();
      this.runtime.lockChannel?.postMessage({ type: "logout", accountId });
    });
  };

  handleRemoteLogoutStart = async (accountId?: string) => {
    if (accountId && this.runtime.accountId && this.runtime.accountId !== accountId) return;
    await this.teardownToLocked(true);
  };

  handleRemoteLogout = async (accountId?: string) => {
    if (accountId && this.runtime.accountId && this.runtime.accountId !== accountId) return;
    this.runtime.serverSessionConfirmedEnded = true;
    if (!accountId || readAccountRegistry().activeAccountId === accountId) {
      setActiveAccount(null);
    }
    await this.teardownToSetup();
  };

  private async executeDeleteLocalData(accountId: string | undefined, needsServerLogout: boolean) {
    await this.runtime.trackStorageWork(async () => {
      await this.runtime.syncDone?.catch(() => {});
      const serverPending = await this.attemptBestEffortServerLogout(needsServerLogout);
      if (accountId) {
        this.runtime.lockChannel?.postMessage({ type: "delete-local", accountId });
        this.runtime.closeStore();
        await deleteAccountStore(accountId);
        removeAccountRecord(accountId);
        setPendingLogout(serverPending ? accountId : null);
      } else {
        this.runtime.closeStore();
        if (!serverPending) setPendingLogout(null);
      }
      set(emptyVaultState(hasLocalOnlyAccount()));
      if (serverPending) set({ pendingLogout: true });
      window.dispatchEvent(new Event("veylo:locked"));
    });
  }

  deleteLocalData = async () => {
    await this.runtime.initializing;
    await withSessionChange(async () => {
      const { accountId, needsServerLogout } = this.resolveLogoutTarget();
      const alreadyHeld = this.runtime.editorLock.status === "held";
      if (alreadyHeld) await this.teardown(true, () => this.setLockedState(false));
      const epoch = this.runtime.lockGeneration;
      await this.actions.transition.runLifecycleTransition(epoch, async ({ advanceEpoch }) => {
        const lockLease = await this.actions.transition.acquireEditor(epoch);
        try {
          if (!alreadyHeld) {
            await this.teardown(true, () => this.setLockedState(false));
            advanceEpoch(this.runtime.lockGeneration);
          }
          await this.executeDeleteLocalData(accountId, needsServerLogout);
        } finally {
          await this.actions.transition.releaseEditor(lockLease?.owner);
        }
      });
    });
  };

  handleRemoteDeleteLocal = async (accountId?: string) => {
    if (accountId && this.runtime.accountId && this.runtime.accountId !== accountId) return;
    await this.teardownToSetup();
  };
}
