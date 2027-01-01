import { lockedStateFromSnapshot, readKeyState } from "@/application/account/key-state.client";
import { writeBackup, readBackup, restoreMissing } from "@/application/backup/backup.client";
import { sealRuntimeVak } from "@/application/devices/device-identity.client";
import { type EditorLockLease } from "@/application/lifecycle/editor-lock.client";
import { type VaultAccountBackupDependencies } from "@/application/vault-dependencies.client";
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
    private actions: VaultAccountBackupDependencies,
  ) {}

  backup = async (recoveryKey: string) => {
    const store = this.runtime.requireStore();
    window.dispatchEvent(new Event("veylo:flush"));
    await this.actions.keys.verifyMaster(recoveryKey);
    await this.runtime.flushWrites();
    this.actions.documents.assertSaved();
    await this.actions.sync.syncForBackup();
    const bundle = await store.bundle();
    return writeBackup(
      store,
      requireValue(bundle),
      { keys: this.runtime.keys, recoveryKey },
      this.actions.attachments.loadAttachment,
    );
  };

  private async cleanupOwnedStore(params: {
    openedNewStore?: LocalStore;
    createdNewDbId?: string;
    registeredNewAccountId?: string;
    lockLease: EditorLockLease | null;
  }) {
    const { openedNewStore, createdNewDbId, registeredNewAccountId, lockLease } = params;
    if (openedNewStore && this.runtime.store === openedNewStore) this.runtime.closeStore();
    if (createdNewDbId && this.actions.transition.holdsEditorLock(lockLease)) {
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
    lockLease: EditorLockLease | null;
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
      lockLease,
      existingStore,
    } = params;
    params.restoredKeys.clear();
    await this.cleanupOwnedStore({
      openedNewStore,
      createdNewDbId,
      registeredNewAccountId,
      lockLease,
    });
    if (epoch !== this.runtime.lockGeneration) return;
    if (!startedOpen && !lockLease && !openedNewStore) return;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions.documents.clearPages();
    this.runtime.generation++;
    if (lockLease) await this.actions.transition.releaseEditor(lockLease.owner);
    await this.publishFailedRestoreState(epoch, accountEpoch, openedNewStore, existingStore);
  }

  private async publishFailedRestoreState(
    epoch: number,
    accountEpoch: number,
    openedNewStore: LocalStore | undefined,
    existingStore: LocalStore | null,
  ) {
    const keepExisting = !openedNewStore && existingStore !== null;
    const snapshot =
      keepExisting && accountEpoch === this.runtime.accountGeneration
        ? await readKeyState(existingStore)
        : undefined;
    if (epoch !== this.runtime.lockGeneration) return;
    if (keepExisting && accountEpoch !== this.runtime.accountGeneration) return;
    set(lockedStateFromSnapshot(snapshot));
  }

  private async persistRestoredVault(options: {
    epoch: number;
    accountEpoch: number;
    existingStore: LocalStore | null;
    openedNew: boolean;
    startedOpen: boolean;
    lockLease: EditorLockLease | null;
    data: Awaited<ReturnType<typeof readBackup>>["backup"];
    targetBundle: Awaited<ReturnType<typeof readBackup>>["backup"]["bundle"];
    restoredKeys: Map<string, CryptoKey>;
    sealedVak: Awaited<ReturnType<VaultAccountBackup["sealRestoredVak"]>>;
  }) {
    const { epoch, accountEpoch, existingStore, openedNew, startedOpen, lockLease } = options;
    const { data, targetBundle, restoredKeys, sealedVak } = options;
    await this.runtime.trackStorageWork(async () => {
      let openedNewStore: LocalStore | undefined;
      let createdNewDbId: string | undefined;
      let registeredNewAccountId: string | undefined;
      try {
        const target = await this.openRestoreStore(existingStore, data.bundle.id);
        openedNewStore = target.openedNewStore;
        createdNewDbId = target.createdNewDbId;
        await restoreMissing(target.store, data, restoredKeys);
        this.actions.transition.assertNotLocked(epoch);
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
          lockLease,
          existingStore,
          restoredKeys,
        });
        throw error;
      }
    });
  }

  restore = async (text: string, recoveryKey: string) => {
    const epoch = this.runtime.lockGeneration;
    await this.actions.transition.runLifecycleTransition(
      epoch,
      async () => {
        const accountEpoch = this.runtime.accountGeneration;
        const existingStore = this.runtime.store;
        const existing = existingStore ? await existingStore.bundle() : undefined;
        const { backup: data, keys: restoredKeys } = await readBackup(text, recoveryKey, existing);
        const startedOpen = useVault.getState().phase === "open";
        const openedNew = !existingStore;
        const targetBundle = existing ?? data.bundle;
        let lockLease: EditorLockLease | null = null;
        let sealedVak: Awaited<ReturnType<VaultAccountBackup["sealRestoredVak"]>>;
        try {
          this.actions.transition.assertNotLocked(epoch);
          lockLease = await this.actions.transition.acquireEditor(epoch);
          this.actions.transition.assertNotLocked(epoch);
          sealedVak = await this.sealRestoredVak(targetBundle, recoveryKey);
          this.runtime.crdt = await import("@/application/pages/page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
          this.actions.transition.assertNotLocked(epoch);
        } catch (error) {
          await this.resetFailedRestore({
            epoch,
            accountEpoch,
            startedOpen,
            lockLease,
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
          lockLease,
          data,
          targetBundle,
          restoredKeys,
          sealedVak,
        });
        try {
          await this.actions.workspaces.loadWorkspaces();
          await this.actions.reading.refresh();
          this.actions.transition.assertNotLocked(epoch);
        } catch (error) {
          await this.resetFailedRestore({
            epoch,
            accountEpoch: this.runtime.accountGeneration,
            startedOpen: true,
            lockLease,
            existingStore: this.runtime.store,
            restoredKeys,
          });
          throw error;
        }
      },
      { mode: "committed" },
    );
  };
}
