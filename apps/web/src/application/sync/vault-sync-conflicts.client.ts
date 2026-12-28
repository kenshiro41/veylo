import * as v from "valibot";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { type SyncWork } from "@/application/sync/sync-work.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultScope } from "@/application/vault-scope.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import {
  canPublishWorkspaceItem,
  requiresCurrentWorkspaceDrafts,
  workspaceAllowsWrites,
  workspaceDraftFloor,
} from "@/application/workspaces/workspace-drafts.client";
import { type Unlocked, decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem, recordSchema, requireValue } from "@veylo/shared";
import {
  assertConflictVersion,
  type LocalStore,
  type LocalItem,
  type Conflict,
} from "@veylo/storage";

type Dependencies = {
  reading: Pick<VaultReading, "assertPageIdentity">;
  scope: Pick<VaultScope, "notesVault">;
  transition: Pick<VaultTransitions, "isOpenGeneration">;
};

export class VaultSyncConflicts {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
    private request: (work: SyncWork) => void,
  ) {}

  mergeConflictPage = (value: unknown, row: LocalItem, remote: PageDocument) => {
    const crdt = requireValue(this.runtime.crdt);
    const live = this.runtime.pageDocuments.get(row.id);
    const candidate = live
      ? crdt.clonePage(live)
      : crdt.loadPage(value, row.item.revisionId, row.item.deleted);
    try {
      if (crdt.mergePage(candidate, remote)) return candidate;
    } catch (error) {
      candidate.doc.destroy();
      throw error;
    }
    candidate.doc.destroy();
  };

  private isStaleConflictScope(
    conflict: Conflict,
    vaultId: string,
    epoch: number,
    accountEpoch: number,
  ) {
    return (
      conflict.local.vaultId !== vaultId ||
      epoch !== this.runtime.generation ||
      accountEpoch !== this.runtime.accountGeneration
    );
  }

  private async saveMergedConflict(
    store: LocalStore,
    conflict: Conflict,
    row: LocalItem,
    encrypted: EncryptedItem,
  ) {
    await store.transaction(
      "rw",
      [store.items, store.queue, store.conflicts, store.revisions, store.meta],
      async () => {
        const current = await store.conflicts.get(row.id);
        const local = await assertConflictVersion(store, {
          item: conflict.remote,
          version: conflict.version,
        });
        if (
          current?.version !== conflict.version ||
          current.remote.revisionId !== conflict.remote.revisionId ||
          local?.item.revisionId !== row.item.revisionId
        ) {
          throw new Error("競合が更新されました。内容を確認して再試行してください");
        }
        await store.queue.where("item.id").equals(row.id).delete();
        await store.items.put({
          id: row.id,
          item: conflict.remote,
          version: conflict.version,
          localOrder: local.localOrder,
        });
        await store.confirmRevision(conflict.remote, conflict.version);
        await store.save(encrypted);
        await store.conflicts.delete(row.id);
      },
    );
  }

  private async persistCandidate(
    candidate: PageDocument,
    row: LocalItem,
    conflict: Conflict,
    {
      store,
      key,
      vault,
      epoch,
      accountEpoch,
    }: {
      store: LocalStore;
      key: CryptoKey;
      vault: { id: string; keyVersion: number };
      epoch: number;
      accountEpoch: number;
    },
  ) {
    const crdt = requireValue(this.runtime.crdt);
    const encrypted = await encryptPage(
      key,
      {
        vaultId: vault.id,
        keyVersion: vault.keyVersion,
        id: row.id,
        deleted: crdt.pageDeleted(candidate),
      },
      crdt.snapshotPage(candidate),
      conflict.remote,
    );
    if (
      !this.actions.transition.isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    await this.saveMergedConflict(store, conflict, row, encrypted);
    if (this.isStaleConflictScope(conflict, vault.id, epoch, accountEpoch)) return;
    const live = this.runtime.pageDocuments.get(row.id);
    if (live) crdt.mergePage(live, candidate);
    this.request({ push: true });
    this.runtime.syncAgain = true;
  }

  mergeConflict = async (
    conflict: Conflict,
    {
      epoch,
      accountEpoch = this.runtime.accountGeneration,
      currentKeys,
      vault,
      key,
      store = this.runtime.requireStore(),
    }: {
      epoch: number;
      accountEpoch?: number;
      currentKeys: Unlocked;
      vault: { id: string; keyVersion: number; kind: "notes" | "passwords" };
      key: CryptoKey;
      store?: LocalStore;
    },
  ) => {
    if (this.isStaleConflictScope(conflict, vault.id, epoch, accountEpoch)) return;
    const row = await assertConflictVersion(store, {
      item: conflict.remote,
      version: conflict.version,
    });
    if (!row) return;
    const localValue = await decryptItem(itemKey(currentKeys, row.item), row.item);
    const remoteValue = await decryptItem(itemKey(currentKeys, conflict.remote), conflict.remote); // Unrelated legacy snapshots retain the existing explicit conflict recovery.
    if (!v.parse(recordSchema, localValue).crdt || !v.parse(recordSchema, remoteValue).crdt) return;
    const crdt = requireValue(this.runtime.crdt);
    const remote = crdt.loadPage(remoteValue, conflict.remote.revisionId, conflict.remote.deleted);
    let candidate: PageDocument | undefined;
    try {
      this.actions.reading.assertPageIdentity(
        remote,
        row.id,
        conflict.remote.deleted,
        "CRDT の識別情報が不正です",
      );
      candidate = this.mergeConflictPage(localValue, row, remote);
      if (!candidate) return;
      await this.persistCandidate(candidate, row, conflict, {
        store,
        key,
        vault,
        epoch,
        accountEpoch,
      });
    } finally {
      candidate?.doc.destroy();
      remote.doc.destroy();
    }
  };

  private async canMergeCurrentDraft(
    store: LocalStore,
    conflict: Conflict,
    target: { version: number; floor: number },
    keys: Unlocked,
  ) {
    const row = await store.items.get(conflict.id);
    return row && (await canPublishWorkspaceItem(store, row.item, keys, target));
  }

  mergeConflicts = async (): Promise<Set<string>> => {
    const touchedIds = new Set<string>();
    if (useVault.getState().phase !== "open") return touchedIds;
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const vault = requireValue(this.actions.scope.notesVault());
    const key = requireValue(currentKeys.get(vault.id));
    const merge = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        const { bundle, workspaces } = useVault.getState();
        const workspace = workspaces.find(({ id }) => id === vault.id);
        if (!workspaceAllowsWrites(workspace)) return;
        const currentOnly = requiresCurrentWorkspaceDrafts(workspace, bundle?.id);
        const floor = workspaceDraftFloor(workspace, bundle?.id);
        for (const conflict of await store.conflictsByVault(vault.id)) {
          if (
            currentOnly &&
            !(await this.canMergeCurrentDraft(
              store,
              conflict,
              { version: vault.keyVersion, floor },
              currentKeys,
            ))
          ) {
            continue;
          }
          touchedIds.add(conflict.id);
          await this.mergeConflict(conflict, {
            epoch,
            accountEpoch,
            currentKeys,
            vault,
            key,
            store,
          });
        }
        return;
      });
    this.runtime.writes = merge;
    await merge;
    return touchedIds;
  };
}
