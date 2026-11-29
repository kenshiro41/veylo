import { loadLocalPasskeys } from "@/application/account/local-passkeys.client";
import { withSessionChange } from "@/application/account/passkeys.client";
import { type ApprovalCommit } from "@/application/devices/device-approval.client";
import {
  loadDeviceIdentity,
  openRuntimeVak,
  sealRuntimeVak,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { VaultCreation } from "@/application/lifecycle/vault-creation.client";
import { verifyLocalKeys } from "@/application/lifecycle/vault-key-verification.client";
import {
  VaultLocalAccounts,
  readStoredAccountSnapshot,
} from "@/application/lifecycle/vault-local-accounts.client";
import { VaultRotation } from "@/application/lifecycle/vault-rotation.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type SealedVak, type VaultRuntime, useVault } from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";
import {
  type Unlocked,
  unlock,
  unlockWithAccessKey,
  unwrapAccessKeyWithRecovery,
} from "@veylo/crypto";
import { type KeyBundle, type KeyResponse, requireValue } from "@veylo/shared";
import { type LocalStore, migrateLegacyStore, readAccountRegistry } from "@veylo/storage";

const set = useVault.setState;

export class VaultLifecycle {
  createLocalVault: VaultCreation["createLocalVault"];
  createSyncedVault: VaultCreation["createSyncedVault"];
  rotate: VaultRotation["rotate"];
  openLocalAccount: VaultLocalAccounts["openLocalAccount"];
  closeLocalAccount: VaultLocalAccounts["closeLocalAccount"];
  private localAccounts: VaultLocalAccounts;

  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {
    const creation = new VaultCreation(runtime, actions);
    const rotation = new VaultRotation(runtime, actions, this.lockVault);
    this.localAccounts = new VaultLocalAccounts(
      runtime,
      actions,
      this.loadStoredVault,
      this.lockVault,
    );
    this.createLocalVault = creation.createLocalVault;
    this.createSyncedVault = creation.createSyncedVault;
    this.rotate = rotation.rotate;
    this.openLocalAccount = this.localAccounts.openLocalAccount;
    this.closeLocalAccount = this.localAccounts.closeLocalAccount;
  }

  initialize = () => {
    return (this.runtime.initializing ??= this.initializeVault().finally(() => {
      this.runtime.initializing = undefined;
    }));
  };

  isOfflineOrUnauthenticated = (error: unknown) => {
    return (
      error instanceof TypeError ||
      (error instanceof DOMException && error.name === "TimeoutError") ||
      (error instanceof ApiError && error.status === 401)
    );
  };

  private loadInitialAccountState = async (
    registry: ReturnType<typeof readAccountRegistry>,
    hasLocalVault: boolean,
  ) => {
    if (registry.activeAccountId) {
      const store = await this.runtime.openStore(registry.activeAccountId);
      await this.loadStoredVault(store, false);
      return (
        useVault.getState().accountKind === "local" && (await loadLocalPasskeys(store)).length > 0
      );
    }
    this.runtime.closeStore();
    if (useVault.getState().phase !== "open") {
      set({
        bundle: undefined,
        pendingKeys: undefined,
        accountId: undefined,
        accountKind: undefined,
        deviceRevoked: false,
        session: null,
        pendingLogout: false,
        hasLocalVault,
        phase: "setup",
      });
    }
    return false;
  };

  initializeVault = async () => {
    this.runtime.retryInitialization = false;
    await withSessionChange(() => migrateLegacyStore());
    const registry = readAccountRegistry();
    const hasLocalVault = registry.accounts.some((entry) => entry.kind === "local");
    if (registry.pendingLogoutAccountId) {
      await this.localAccounts.completePendingLogout(
        registry.pendingLogoutAccountId,
        hasLocalVault,
      );
      return;
    }
    if (await this.loadInitialAccountState(registry, hasLocalVault)) return;
    try {
      const session = await this.actions().refreshSession();
      if (session?.approved) {
        await this.actions().syncNow();
      }
    } catch (error) {
      if (!this.isOfflineOrUnauthenticated(error)) {
        this.runtime.retryInitialization = !useVault.getState().session;
        this.actions().report(error);
        return;
      }
      if (error instanceof ApiError) {
        if (useVault.getState().session) this.actions().clearCloudSession();
      } else this.runtime.retryInitialization = !useVault.getState().session;
    }
  };

  private loadStoredVault = async (store: LocalStore, pendingLogout: boolean) => {
    const snapshot = await readStoredAccountSnapshot(
      store,
      this.actions().pendingKeys,
      pendingLogout,
    );
    if (useVault.getState().phase === "open") return;
    set(snapshot);
  };

  openVault = async (recoveryKey: string) => {
    const store = this.runtime.requireStore();
    const approval = await this.recoveryApproval(store);
    await this.openBundle(
      async (bundle) => {
        if (bundle.passkeyAccess) {
          const vakBytes = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
          try {
            const opened = await unlockWithAccessKey(bundle, vakBytes);
            const sealedVak = await sealRuntimeVak(vakBytes, bundle.passkeyAccess.keyVersion ?? 1);
            return { opened, sealedVak };
          } finally {
            vakBytes.fill(0);
          }
        }
        return { opened: await unlock(bundle, recoveryKey) };
      },
      {
        approval,
      },
    );
    await this.maybeStoreRecoverySelfGrant(store);
  };

  private async recoveryApproval(store: LocalStore): Promise<ApprovalCommit | undefined> {
    const { session } = useVault.getState();
    if (!session?.approved || !(await this.actions().pendingKeys(store))) return;
    const request = await loadApprovalRequest(store, session);
    if (request) return { request };
  }

  private async maybeStoreRecoverySelfGrant(store: LocalStore) {
    const sealed = this.runtime.sealedVak;
    const { session, approvalRequest } = useVault.getState();
    if (!sealed || !navigator.onLine || !session?.approved || approvalRequest) return;
    const identity = await loadDeviceIdentity(store);
    if (!identity || identity.deviceId !== session.deviceId) return;
    const vakBytes = await openRuntimeVak(sealed);
    try {
      await storeSelfDeviceGrant(identity, session.userId, vakBytes, sealed.keyVersion);
      await this.actions().refreshSession();
      this.runtime.lockChannel?.postMessage("session");
    } catch {
      // Keep the unlocked vault usable; subsequent unlock retries self-grant persistence.
    } finally {
      vakBytes.fill(0);
    }
  }

  openWithAccessKey = (
    vakBytes: Uint8Array,
    epoch = this.runtime.lockGeneration,
    expectedKeys?: KeyResponse,
    approval?: ApprovalCommit,
  ) =>
    this.openBundle(
      async (bundle, pending) => {
        if (JSON.stringify(pending) !== JSON.stringify(expectedKeys))
          throw new Error("鍵が更新されました。もう一度解除してください");
        return {
          opened: await unlockWithAccessKey(bundle, vakBytes),
          sealedVak: await sealRuntimeVak(vakBytes, bundle.passkeyAccess?.keyVersion ?? 1),
        };
      },
      { epoch, approval },
    );

  private async openBundle(
    open: (
      bundle: KeyBundle,
      pending?: KeyResponse,
    ) => Promise<{ opened: Unlocked; sealedVak?: SealedVak }>,
    {
      epoch = this.runtime.lockGeneration,
      approval,
    }: {
      epoch?: number;
      approval?: ApprovalCommit;
    } = {},
  ) {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    this.actions().assertNotLocked(epoch);
    const pending = await this.openTarget(store, approval);
    const bundle = pending?.bundle ?? (await store.bundle());
    this.actions().assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration)
      throw new Error("保管庫はロックされています");
    if (!bundle) return;
    const { opened, sealedVak } = await open(bundle, pending);
    await this.activateVault(store, bundle, opened, {
      pending,
      epoch,
      accountEpoch,
      sealedVak,
      approval,
    });
  }

  private async openTarget(store: LocalStore, approval?: ApprovalCommit) {
    const pending = await this.actions().pendingKeys(store);
    const { session } = useVault.getState();
    if (approval) return requireValue(pending);
    if (pending && session && (await loadApprovalRequest(store, session))) {
      throw new Error("承認確認情報を入力するか、復旧キーを使ってください");
    }
    return pending;
  }

  private async activateVault(
    store: LocalStore,
    bundle: KeyBundle,
    opened: Unlocked,
    {
      pending,
      epoch,
      accountEpoch,
      sealedVak,
      approval,
    }: {
      pending: Awaited<ReturnType<VaultActions["pendingKeys"]>>;
      epoch: number;
      accountEpoch: number;
      sealedVak?: SealedVak;
      approval?: ApprovalCommit;
    },
  ) {
    const previousActivation = this.runtime.activating;
    const activation = (async () => {
      if (previousActivation && previousActivation.epoch === epoch) {
        await previousActivation.promise.catch(() => {});
      }
      if (this.runtime.locking) {
        await this.runtime.locking.catch(() => {});
      }
      this.actions().assertNotLocked(epoch);
      if (accountEpoch !== this.runtime.accountGeneration)
        throw new Error("保管庫はロックされています");
      if (!pending && useVault.getState().phase === "open") {
        opened.clear();
        return;
      }
      await this.actions().acquireEditor(epoch);
      this.runtime.crdt = await import("@/application/pages/page-crdt.client");
      if (pending) {
        await verifyLocalKeys(store, bundle, opened, await this.actions().cachedWorkspaces());
        this.actions().assertNotLocked(epoch);
        if (accountEpoch !== this.runtime.accountGeneration)
          throw new Error("保管庫はロックされています");
        await this.actions().saveKeyBundle(store, bundle, {
          version: pending.version,
          verified: pending,
          approval,
        });
      }
      this.actions().assertNotLocked(epoch);
      if (accountEpoch !== this.runtime.accountGeneration)
        throw new Error("保管庫はロックされています");
      this.actions().clearPendingPasskey();
      this.runtime.keys = opened;
      this.runtime.sealedVak = sealedVak;
      this.runtime.generation++;
      set({
        bundle,
        phase: "open",
        approvalNotice: undefined,
        error: "",
        syncStatus: "この端末に保存",
      });
      await this.openLocalPages(store, epoch, accountEpoch);
    })();
    const entry = { epoch, promise: activation };
    this.runtime.activating = entry;
    try {
      await activation;
    } catch (e) {
      opened.clear();
      await this.handleActivationFailure(epoch, e);
    } finally {
      if (this.runtime.activating === entry) this.runtime.activating = undefined;
    }
  }

  private async handleActivationFailure(epoch: number, error: unknown): Promise<never> {
    if (epoch !== this.runtime.lockGeneration) throw error;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    this.runtime.generation++;
    await this.actions().releaseEditor(epoch);
    set({
      phase: "locked",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
    throw error;
  }

  private async openLocalPages(store: LocalStore, epoch: number, accountEpoch: number) {
    await this.actions().loadWorkspaces();
    this.actions().assertNotLocked(epoch);
    if (accountEpoch !== this.runtime.accountGeneration)
      throw new Error("保管庫はロックされています");
    try {
      await this.actions().refresh();
    } catch (error) {
      this.actions().assertNotLocked(epoch);
      if (accountEpoch !== this.runtime.accountGeneration) throw error;
      const personalId = requireValue(this.actions().personalVault()).id;
      if (useVault.getState().workspaceId === personalId) throw error;
      this.runtime.generation++;
      this.actions().clearPages();
      set({ workspaceId: personalId, items: [], selected: null });
      await this.actions().refresh();
      this.actions().assertNotLocked(epoch);
      if (accountEpoch !== this.runtime.accountGeneration)
        throw new Error("保管庫はロックされています", { cause: error });
      await store.meta.put({ key: "workspaceId", value: personalId });
      set({
        error:
          "共有ワークスペースを開けなかったため、個人ワークスペースを開きました。共有メモを開くには所有者に確認してください",
      });
    }
    this.actions().assertNotLocked(epoch);
  }

  private finalizeLock(lockEpoch: number, keepEditor: boolean): Promise<void> {
    const unsaved = this.runtime.dirtyPages.size;
    this.runtime.generation++;
    this.actions().resetSyncQueue();
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    const releasePromise = keepEditor
      ? (this.actions().transferEditorLock(lockEpoch), Promise.resolve())
      : this.actions().releaseEditor();
    set({
      phase: useVault.getState().bundle || useVault.getState().pendingKeys ? "locked" : "setup",
      items: [],
      selected: null,
      conflicts: 0,
      workspaces: [],
      workspaceId: null,
      approvalNotice: undefined,
      error: unsaved
        ? "保存できていない変更がありました。ロックにより保存前の内容は破棄されました。保存済みデータを確認してください。"
        : "",
    });
    window.dispatchEvent(new Event("veylo:locked"));
    return releasePromise;
  }

  lockVault = async (keepEditor = false, broadcast = true) => {
    const lockEpoch = ++this.runtime.lockGeneration;
    this.actions().clearPendingPasskey();
    if (broadcast) this.runtime.lockChannel?.postMessage("lock");
    window.dispatchEvent(new Event("veylo:flush"));
    const previousLock = this.runtime.locking;
    const task =
      !previousLock && !this.runtime.hasPendingWrites
        ? this.finalizeLock(lockEpoch, keepEditor)
        : (async () => {
            if (previousLock) await previousLock.catch(() => {});
            let pendingWrites: Promise<void>;
            do {
              pendingWrites = this.runtime.writes;
              await pendingWrites.catch(() => {});
            } while (pendingWrites !== this.runtime.writes);
            await this.finalizeLock(lockEpoch, keepEditor);
          })();
    this.runtime.locking = task;
    try {
      await task;
    } finally {
      if (this.runtime.locking === task) this.runtime.locking = undefined;
    }
  };
}
