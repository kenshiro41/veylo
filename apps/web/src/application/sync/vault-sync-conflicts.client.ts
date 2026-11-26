import * as vb from "valibot";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { type SyncWork } from "@/application/sync/sync-work.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { type Unlocked, decryptItem, itemKey } from "@veylo/crypto";
import { recordSchema, requireValue } from "@veylo/shared";
import { type LocalItem, type Conflict } from "@veylo/storage";

export class VaultSyncConflicts {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private request: (work: SyncWork) => void,
  ) {}

  mergeConflictPage = (value: unknown, row: LocalItem, remote: PageDocument) => {
    const local =
      this.runtime.pageDocuments.get(row.id) ??
      requireValue(this.runtime.crdt).loadPage(value, row.item.revisionId, row.item.deleted);
    try {
      if (!requireValue(this.runtime.crdt).mergePage(local, remote)) return;
      this.runtime.pageDocuments.set(row.id, local);
      return local;
    } finally {
      if (this.runtime.pageDocuments.get(row.id) !== local) local.doc.destroy();
    }
  };

  mergeConflict = async (
    conflict: Conflict,
    {
      epoch,
      currentKeys,
      vault,
      key,
    }: {
      epoch: number;
      currentKeys: Unlocked;
      vault: { id: string; keyVersion: number; kind: "notes" | "passwords" };
      key: CryptoKey;
    },
  ) => {
    if (conflict.local.vaultId !== vault.id || epoch !== this.runtime.generation) return;
    const row = await db.items.get(conflict.id);
    if (!row) return;
    const localValue = await decryptItem(itemKey(currentKeys, row.item), row.item);
    const remoteValue = await decryptItem(itemKey(currentKeys, conflict.remote), conflict.remote); // Unrelated legacy snapshots retain the existing explicit conflict recovery.
    if (!vb.parse(recordSchema, localValue).crdt || !vb.parse(recordSchema, remoteValue).crdt) return;
    const remote = requireValue(this.runtime.crdt).loadPage(
      remoteValue,
      conflict.remote.revisionId,
      conflict.remote.deleted,
    );
    try {
      this.actions().assertPageIdentity(
        remote,
        row.id,
        conflict.remote.deleted,
        "CRDT の識別情報が不正です",
      );
      const local = this.mergeConflictPage(localValue, row, remote);
      if (!local) return;
      const encrypted = await encryptPage(
        key,
        {
          vaultId: vault.id,
          keyVersion: vault.keyVersion,
          id: row.id,
          deleted: requireValue(this.runtime.crdt).pageDeleted(local),
        },
        requireValue(this.runtime.crdt).snapshotPage(local),
        conflict.remote,
      );
      if (!this.actions().isOpenGeneration(epoch)) return;
      await db.transaction("rw", [db.items, db.queue, db.conflicts, db.revisions], async () => {
        await db.items.put({ id: row.id, item: conflict.remote, version: conflict.version });
        await db.revisions.put({
          id: conflict.remote.revisionId,
          itemId: row.id,
          item: conflict.remote,
          version: conflict.version,
        });
        await db.save(encrypted);
        await db.conflicts.delete(row.id);
      });
      this.request({ push: true });
      this.runtime.syncAgain = true;
    } finally {
      remote.doc.destroy();
    }
  };

  mergeConflicts = async () => {
    if (useVault.getState().phase !== "open") return;
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const vault = requireValue(this.actions().notesVault());
    const key = requireValue(currentKeys.get(vault.id));
    const merge = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        for (const conflict of await db.conflicts.toArray())
          await this.mergeConflict(conflict, { epoch, currentKeys, vault, key });
        return;
      });
    this.runtime.writes = merge;
    await merge;
  };
}
