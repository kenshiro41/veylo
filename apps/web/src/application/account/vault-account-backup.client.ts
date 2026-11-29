import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { writeBackup, readBackup, restoreMissing } from "@/application/backup/backup.client";
import { sealRuntimeVak } from "@/application/devices/device-identity.client";
import {
  PENDING_ROTATION_UNVERIFIED_MESSAGE,
  readPendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type Unlocked, unwrapAccessKeyWithRecovery } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import {
  type LocalStore,
  accountStoreExists,
  deleteAccountStore,
  readAccountRegistry,
  registerAccount,
  removeAccountRecord,
} from "@veylo/storage";

const set = useVault.setState;

export class VaultAccountBackup {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { keys: VaultAccountKeys },
  ) {}

  backup = async (recoveryKey: string) => {
    const store = this.runtime.requireStore();
    window.dispatchEvent(new Event("veylo:flush"));
    await this.related().keys.verifyMaster(recoveryKey);
    await this.runtime.writes;
    this.actions().assertSaved();
    await this.actions().syncForBackup();
    const bundle = await store.bundle();
    return writeBackup(
      store,
      requireValue(bundle),
      this.runtime.keys,
      this.actions().loadAttachment,
    );
  };

  private async cleanupOwnedStore(params: {
    openedNewStore?: LocalStore;
    createdNewDbId?: string;
    registeredNewAccountId?: string;
    lockOwner: symbol | null;
  }) {
    const { openedNewStore, createdNewDbId, registeredNewAccountId, lockOwner } = params;
    if (openedNewStore && this.runtime.store === openedNewStore) this.runtime.closeStore();
    if (createdNewDbId && this.actions().holdsEditorLock(lockOwner)) {
      await deleteAccountStore(createdNewDbId).catch(() => {});
      if (registeredNewAccountId) removeAccountRecord(registeredNewAccountId);
    }
  }

  private async openRestoreStore(existingStore: LocalStore | null, accountId: string) {
    if (existingStore) return { store: existingStore };
    const existedBefore = await accountStoreExists(accountId);
    const store = await this.runtime.openStore(accountId);
    return {
      store,
      openedNewStore: store,
      createdNewDbId: existedBefore ? undefined : accountId,
    };
  }

  private async sealRestoredVak(
    targetBundle: Awaited<ReturnType<typeof readBackup>>["backup"]["bundle"],
    recoveryKey: string,
  ) {
    if (!targetBundle.passkeyAccess) return this.runtime.sealedVak;
    const vakBytes = await unwrapAccessKeyWithRecovery(targetBundle, recoveryKey);
    try {
      return await sealRuntimeVak(vakBytes, targetBundle.passkeyAccess.keyVersion ?? 1);
    } finally {
      vakBytes.fill(0);
    }
  }

  private async resetFailedRestore(params: {
    epoch: number;
    accountEpoch: number;
    openedNewStore?: LocalStore;
    createdNewDbId?: string;
    registeredNewAccountId?: string;
    startedOpen: boolean;
    lockOwner: symbol | null;
    existingStore: LocalStore | null;
    restoredKeys: Unlocked;
  }) {
    const {
      epoch,
      accountEpoch,
      openedNewStore,
      createdNewDbId,
      registeredNewAccountId,
      startedOpen,
      lockOwner,
      existingStore,
    } = params;
    params.restoredKeys.clear();
    await this.cleanupOwnedStore({
      openedNewStore,
      createdNewDbId,
      registeredNewAccountId,
      lockOwner,
    });
    if (epoch !== this.runtime.lockGeneration) return;
    if (startedOpen || lockOwner) {
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.actions().clearPages();
      this.runtime.generation++;
      await this.actions().releaseEditor(lockOwner ?? undefined);
    }
    await this.publishFailedRestoreState(epoch, accountEpoch, openedNewStore, existingStore);
  }

  private async publishFailedRestoreState(
    epoch: number,
    accountEpoch: number,
    openedNewStore: LocalStore | undefined,
    existingStore: LocalStore | null,
  ) {
    const keepExisting = !openedNewStore && existingStore !== null;
    const bundle =
      keepExisting && accountEpoch === this.runtime.accountGeneration
        ? await existingStore.bundle()
        : undefined;
    if (epoch !== this.runtime.lockGeneration) return;
    if (keepExisting && accountEpoch !== this.runtime.accountGeneration) return;
    set({
      bundle,
      phase: bundle || useVault.getState().pendingKeys ? "locked" : "setup",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
  }

  private async persistRestoredVault(options: {
    epoch: number;
    accountEpoch: number;
    existingStore: LocalStore | null;
    openedNew: boolean;
    startedOpen: boolean;
    lockOwner: symbol | null;
    data: Awaited<ReturnType<typeof readBackup>>["backup"];
    targetBundle: Awaited<ReturnType<typeof readBackup>>["backup"]["bundle"];
    restoredKeys: Map<string, CryptoKey>;
    sealedVak: Awaited<ReturnType<VaultAccountBackup["sealRestoredVak"]>>;
  }) {
    const { epoch, accountEpoch, existingStore, openedNew, startedOpen, lockOwner } = options;
    const { data, targetBundle, restoredKeys, sealedVak } = options;
    await this.runtime.trackStorageWork(async () => {
      let openedNewStore: LocalStore | undefined;
      let createdNewDbId: string | undefined;
      let registeredNewAccountId: string | undefined;
      try {
        const target = await this.openRestoreStore(existingStore, data.bundle.id);
        openedNewStore = target.openedNewStore;
        createdNewDbId = target.createdNewDbId;
        if (await readPendingRotation(target.store))
          throw new Error(PENDING_ROTATION_UNVERIFIED_MESSAGE);
        if (await this.actions().pendingKeys(target.store))
          throw new Error("クラウドの鍵で保管庫を解除してから復元してください");
        await restoreMissing(target.store, data);
        this.actions().assertNotLocked(epoch);
        if (openedNew) {
          const hadRegistry = readAccountRegistry().accounts.some((e) => e.id === data.bundle.id);
          registerAccount(data.bundle.id, "local", true);
          if (!hadRegistry) registeredNewAccountId = data.bundle.id;
        }
        this.runtime.keys.clear();
        this.runtime.sealedVak = sealedVak;
        this.runtime.keys = restoredKeys;
        this.runtime.generation++;
        set({
          bundle: targetBundle,
          accountId: data.bundle.id,
          accountKind: openedNew ? "local" : useVault.getState().accountKind,
          hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
          phase: "open",
        });
      } catch (error) {
        await this.resetFailedRestore({
          epoch,
          accountEpoch,
          openedNewStore,
          createdNewDbId,
          registeredNewAccountId,
          startedOpen,
          lockOwner,
          existingStore,
          restoredKeys,
        });
        throw error;
      }
    });
  }

  restore = async (text: string, recoveryKey: string) => {
    const epoch = this.runtime.lockGeneration;
    await this.actions().runLifecycleTransition(epoch, async () => {
      const accountEpoch = this.runtime.accountGeneration;
      const existingStore = this.runtime.store;
      const existing = existingStore ? await existingStore.bundle() : undefined;
      const { backup: data, keys: restoredKeys } = await readBackup(text, recoveryKey, existing);
      const startedOpen = useVault.getState().phase === "open";
      const openedNew = !existingStore;
      const targetBundle = existing ?? data.bundle;
      let lockOwner: symbol | null = null;
      let sealedVak: Awaited<ReturnType<VaultAccountBackup["sealRestoredVak"]>>;
      try {
        this.actions().assertNotLocked(epoch);
        lockOwner = await this.actions().acquireEditor(epoch);
        this.actions().assertNotLocked(epoch);
        sealedVak = await this.sealRestoredVak(targetBundle, recoveryKey);
        this.runtime.crdt = await import("@/application/pages/page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
        this.actions().assertNotLocked(epoch);
      } catch (error) {
        await this.resetFailedRestore({
          epoch,
          accountEpoch,
          startedOpen,
          lockOwner,
          existingStore,
          restoredKeys,
        });
        throw error;
      }
      await this.persistRestoredVault({
        epoch,
        accountEpoch,
        existingStore,
        openedNew,
        startedOpen,
        lockOwner,
        data,
        targetBundle,
        restoredKeys,
        sealedVak,
      });
      try {
        await this.actions().loadWorkspaces();
        await this.actions().refresh();
        this.actions().assertNotLocked(epoch);
      } catch (error) {
        await this.resetFailedRestore({
          epoch,
          accountEpoch: this.runtime.accountGeneration,
          startedOpen: true,
          lockOwner,
          existingStore: this.runtime.store,
          restoredKeys,
        });
        throw error;
      }
    });
  };
}
