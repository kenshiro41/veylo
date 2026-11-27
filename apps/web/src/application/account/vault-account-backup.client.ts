import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { writeBackup, readBackup, restoreMissing } from "@/application/backup/backup.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type Unlocked } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import {
  type LocalStore,
  deleteAccountStore,
  readAccountRegistry,
  registerAccount,
} from "@veylo/storage";

const set = useVault.setState;

export class VaultAccountBackup {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { keys: VaultAccountKeys },
  ) {}

  backup = async (password: string, recovery = false) => {
    const store = this.runtime.requireStore();
    window.dispatchEvent(new Event("veylo:flush"));
    await this.related().keys.verifyMaster(password, recovery);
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

  private async resetFailedRestore(params: {
    epoch: number;
    openedNew: boolean;
    backupAccountId: string;
    existingStore: LocalStore | null;
    restoredKeys: Unlocked;
  }) {
    const { epoch, openedNew, backupAccountId, existingStore, restoredKeys } = params;
    restoredKeys.clear();
    if (openedNew) {
      this.runtime.closeStore();
      await deleteAccountStore(backupAccountId).catch(() => {});
    }
    if (epoch !== this.runtime.lockGeneration) return;
    this.runtime.keys.clear();
    this.runtime.sealedVak = undefined;
    this.actions().clearPages();
    this.runtime.generation++;
    this.actions().releaseEditor();
    const bundle = !openedNew && existingStore ? await existingStore.bundle() : undefined;
    set({
      bundle,
      phase: bundle || useVault.getState().pendingKeys ? "locked" : "setup",
      items: [],
      selected: null,
      workspaces: [],
      workspaceId: null,
    });
  }

  restore = async (text: string, password: string, recovery = false) => {
    const epoch = this.runtime.lockGeneration;
    const existingStore = this.runtime.store;
    const existing = existingStore ? await existingStore.bundle() : undefined;
    const { backup: data, keys: restoredKeys } = await readBackup(
      text,
      password,
      recovery,
      existing,
    );
    const openedNew = !existingStore;
    const store = existingStore ?? (await this.runtime.openStore(data.bundle.id));
    try {
      this.actions().assertNotLocked(epoch);
      this.runtime.crdt = await import("@/application/pages/page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
      await this.actions().acquireEditor(epoch);
      await restoreMissing(store, data);
      if (openedNew) {
        registerAccount(data.bundle.id, data.bundle.passkeyAccess ? "cloud" : "local", true);
      }
      this.actions().assertNotLocked(epoch);
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.runtime.keys = restoredKeys;
      this.runtime.generation++;
      set({
        bundle: existing ?? data.bundle,
        accountId: data.bundle.id,
        hasLocalVault: readAccountRegistry().accounts.some((entry) => entry.kind === "local"),
        phase: "open",
      });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      this.actions().assertNotLocked(epoch);
    } catch (error) {
      await this.resetFailedRestore({
        epoch,
        openedNew,
        backupAccountId: data.bundle.id,
        existingStore,
        restoredKeys,
      });
      throw error;
    }
  };
}
