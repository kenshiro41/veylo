import {
  recordSchema,
  type SyncEvent,
  type Workspace,
  type Attachment,
  requireValue,
  attachmentSchema,
  pullSchema,
} from "@veylo/shared";
import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { type PageDocument } from "./page-crdt.client";
import { type LocalItem, type Conflict } from "@veylo/storage";
import {
  type Unlocked,
  encryptItem,
  decryptItem,
  itemKey,
  encryptAttachment,
  decryptAttachment,
} from "@veylo/crypto";
import { applySyncEvent, synchronize } from "@veylo/sync";
import { api, request, ApiError } from "@veylo/api-client";
const set = useVault.setState;
export class VaultSync {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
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
    if (!recordSchema.parse(localValue).crdt || !recordSchema.parse(remoteValue).crdt) return;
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
      const encrypted = await encryptItem(
        key,
        vault.id,
        vault.keyVersion,
        row.id,
        requireValue(this.runtime.crdt).snapshotPage(local),
        requireValue(this.runtime.crdt).pageDeleted(local),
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
  reportSyncFailure = (error: unknown) => {
    if (useVault.getState().cloud) set({ syncStatus: "同期を再試行します" }); // Network failures keep the outbox and use the retry indicator; other failures need a notice.
    if (!(error instanceof TypeError)) this.actions().report(error);
  };
  syncInBackground = ({ ifIdle = false } = {}) => {
    if (ifIdle && this.runtime.syncDone) return;
    this.syncNow().catch(this.reportSyncFailure);
  };
  syncNow = (): Promise<void> => {
    if (this.runtime.syncDone) {
      this.runtime.syncAgain = true;
      return this.runtime.syncDone;
    }
    const state = useVault.getState();
    if (!state.cloud || !state.approved || this.runtime.changingWorkspace) return Promise.resolve();
    if (!navigator.onLine)
      return Promise.reject(
        new TypeError("オフラインです。オンラインに戻ってから同期してください"),
      );
    this.runtime.syncDone = this.runSync().then(
      () => {
        this.runtime.syncDone = undefined;
        if (this.runtime.syncAgain) return this.syncNow();
        return;
      },
      (error: unknown) => {
        this.runtime.syncDone = undefined;
        throw error;
      },
    );
    return this.runtime.syncDone;
  };
  shouldSyncAgain = () => {
    const state = useVault.getState();
    return (
      this.runtime.syncAgain &&
      state.cloud &&
      state.approved &&
      navigator.onLine &&
      !this.runtime.changingWorkspace
    );
  };
  syncIteration = async () => {
    this.runtime.syncAgain = false;
    window.dispatchEvent(new Event("veylo:flush"));
    await this.runtime.writes;
    await this.actions().connectKeys();
    if (useVault.getState().phase !== "open") {
      set({ syncStatus: "保管庫を解除して同期してください" });
      return false;
    }
    await this.actions().loadWorkspaces(true);
    const currentVaultId = requireValue(this.actions().notesVault()).id;
    const workspaces = await this.actions().cachedWorkspaces();
    const pendingVaultIds = (await db.queue.toArray()).map((m) => m.item.vaultId);
    const events = this.runtime.realtimeEvents;
    this.runtime.realtimeEvents = [];
    await this.applyRealtimeEvents(events, currentVaultId);
    for (const vaultId of new Set([currentVaultId, ...pendingVaultIds]))
      await this.syncVault(vaultId, currentVaultId, workspaces);
    return true;
  };
  upgradeQueuedItems = async (vaultId: string, version: number) => {
    const upgrade = this.runtime.writes.then(async () => {
      const epoch = this.runtime.generation;
      for (const queued of await db.queue.toArray()) {
        if (queued.item.vaultId !== vaultId || queued.item.keyVersion === version) continue;
        if (queued.item.keyVersion > version)
          throw new Error("鍵バージョンの巻き戻しを検出しました");
        await this.actions().validateIncomingItem(queued.item);
        const value = await decryptItem(itemKey(this.runtime.keys, queued.item), queued.item);
        const item = await encryptItem(
          requireValue(this.runtime.keys.get(vaultId)),
          vaultId,
          version,
          queued.item.id,
          value,
          queued.item.deleted,
        );
        this.actions().assertOpenGeneration(epoch);
        await db.save(item);
      }
      return;
    });
    this.runtime.writes = upgrade.catch(() => {});
    await upgrade;
  };
  uploadPendingAttachment = async (
    row: { id: string; asset: Attachment; uploaded: number },
    vaultId: string,
    version: number,
  ) => {
    let asset = row.asset;
    if (asset.keyVersion !== version) {
      // A lost upload response may leave an immutable historical file on the server.
      try {
        const existing = attachmentSchema.parse(await request(`/files/${row.id}`));
        if (JSON.stringify(existing) !== JSON.stringify(attachmentSchema.parse(asset)))
          throw new Error("添付データの差し替えを検出しました");
        await db.attachments.update(row.id, { uploaded: 1 });
        return;
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      }
      const epoch = this.runtime.generation;
      const bytes = await decryptAttachment(this.runtime.keys, asset);
      try {
        asset = await encryptAttachment(
          requireValue(this.runtime.keys.get(vaultId)),
          vaultId,
          version,
          bytes,
          row.id,
        );
      } finally {
        bytes.fill(0);
      }
      this.actions().assertOpenGeneration(epoch);
      await db.attachments.put({ ...row, asset });
    }
    await request(`/files/${row.id}`, asset, "PUT");
    await db.attachments.update(row.id, { uploaded: 1 });
  };
  syncVault = async (vaultId: string, currentVaultId: string, workspaces: Workspace[]) => {
    const shared = workspaces.some((w) => w.id === vaultId && w.access && !w.revoked);
    if (vaultId !== requireValue(this.actions().personalVault()).id && !shared) return;
    const version = shared
      ? (requireValue(workspaces.find((w) => w.id === vaultId)).keyVersion ?? 1)
      : requireValue(this.actions().personalVault()).keyVersion;
    await this.upgradeQueuedItems(vaultId, version);
    for (const row of await db.attachments
      .where("uploaded")
      .equals(0)
      .filter((r) => r.asset.vaultId === vaultId)
      .toArray()) {
      await this.uploadPendingAttachment(row, vaultId, version);
    }
    await synchronize(
      db,
      {
        ...api,
        pull: shared
          ? async (cursor) =>
              pullSchema.parse(await request(`/sync?workspace=${vaultId}&cursor=${cursor}`))
          : api.pull,
        push: (mutation) =>
          this.runtime.socket && vaultId === currentVaultId
            ? this.runtime.socket.push(mutation)
            : api.push(mutation),
      },
      vaultId,
      (item) => this.actions().validateIncomingItem(item, true),
    );
    if (vaultId === currentVaultId) {
      await this.mergeConflicts();
      await this.runtime.writes;
      if (useVault.getState().phase === "open") await this.actions().refresh();
    }
  };
  applyRealtimeEvents = async (events: SyncEvent[], currentVaultId: string) => {
    for (const event of events) {
      if (event.item.vaultId !== currentVaultId) throw new Error("不正な保管庫の同期要求です");
      await applySyncEvent(db, event, (item) => this.actions().validateIncomingItem(item, true));
    }
  };
  runSync = async () => {
    set({ syncStatus: "同期しています…" });
    try {
      do {
        if (!(await this.syncIteration())) return;
      } while (this.shouldSyncAgain());
      set({
        syncStatus: (await db.meta.where("key").startsWith("unverified:").count())
          ? "未認証の更新があります。所有者に確認してください"
          : "同期済み",
        pending: await this.actions().pendingCount(),
        conflicts: await this.actions().conflictCount(),
      });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) this.actions().clearCloudSession();
      else set({ syncStatus: "同期を再試行します" });
      throw e;
    }
  };
}
