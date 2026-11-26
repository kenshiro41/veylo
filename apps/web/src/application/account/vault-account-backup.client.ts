import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { writeBackup, readBackup, restoreMissing } from "@/application/backup/backup.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { requireValue } from "@veylo/shared";

const set = useVault.setState;

export class VaultAccountBackup {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private related: () => { keys: VaultAccountKeys },
  ) {}

  backup = async (password: string, recovery = false) => {
    window.dispatchEvent(new Event("veylo:flush"));
    await this.related().keys.verifyMaster(password, recovery);
    await this.runtime.writes;
    this.actions().assertSaved();
    await this.actions().syncForBackup();
    const bundle = await db.bundle();
    return writeBackup(db, requireValue(bundle), this.runtime.keys, this.actions().loadAttachment);
  };

  restore = async (text: string, password: string, recovery = false) => {
    const epoch = this.runtime.lockGeneration;
    const existing = await db.bundle();
    const { backup: data, keys: restoredKeys } = await readBackup(
      text,
      password,
      recovery,
      existing,
    );
    try {
      this.actions().assertNotLocked(epoch);
      this.runtime.crdt = await import("@/application/pages/page-crdt.client"); // Import only missing items: restoring an old backup must never overwrite newer edits.
      await this.actions().acquireEditor(epoch);
      await restoreMissing(db, data);
      this.actions().assertNotLocked(epoch);
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.runtime.keys = restoredKeys;
      this.runtime.generation++;
      set({ bundle: existing ?? data.bundle, phase: "open" });
      await this.actions().loadWorkspaces();
      await this.actions().refresh();
      this.actions().assertNotLocked(epoch);
    } catch (error) {
      restoredKeys.clear();
      if (epoch !== this.runtime.lockGeneration) throw error;
      this.runtime.keys.clear();
      this.runtime.sealedVak = undefined;
      this.actions().clearPages();
      this.runtime.generation++;
      this.actions().releaseEditor();
      const bundle = await db.bundle();
      set({
        bundle,
        phase: bundle || useVault.getState().pendingKeys ? "locked" : "setup",
        items: [],
        selected: null,
        workspaces: [],
        workspaceId: null,
      });
      throw error;
    }
  };
}
