import {
  recordSchema,
  type EncryptedItem,
  type SyncStatus,
  type Workspace,
  type Attachment,
  requireValue,
  attachmentSchema,
  pullSchema,
  syncFingerprint,
  workspaceFingerprint,
  isRecord,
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
import { synchronize } from "@veylo/sync";
import { api, request, ApiError } from "@veylo/api-client";
const set = useVault.setState;
type SyncWork = { keys?: boolean; workspaces?: boolean; pull?: boolean; cursor?: number };
const fullSync = { keys: true, workspaces: true, pull: true };
function shouldRefreshWorkspaceMetadata(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  return (
    [404, 422].includes(error.status) ||
    (error.status === 403 && isRecord(error.data) && error.data.error === "WORKSPACE_READ_ONLY")
  );
}
export class VaultSync {
  private requested: SyncWork = {};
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
    if (useVault.getState().session) set({ syncStatus: "同期を再試行します" }); // Network failures keep the outbox and use the retry indicator; other failures need a notice.
    if (!(error instanceof TypeError)) this.actions().report(error);
  };
  syncInBackground = ({
    ifIdle = false,
    work = fullSync,
  }: { ifIdle?: boolean; work?: SyncWork } = {}) => {
    if (ifIdle && this.runtime.syncDone) return;
    this.sync(work).catch(this.reportSyncFailure);
  };
  pollSync = () => {
    if (this.retryInitialization() || this.checkPendingApproval()) return;
    if (!this.runtime.socket?.ready) this.syncInBackground({ ifIdle: true });
  };
  resumeSync = () => {
    if (this.retryInitialization() || this.checkPendingApproval()) return;
    const { phase, bundle } = useVault.getState();
    if (phase === "locked" && bundle) return;
    if (!this.runtime.socket?.check()) this.syncInBackground();
  };
  private retryInitialization() {
    if (!this.runtime.retryInitialization || useVault.getState().session) return false;
    this.actions().initialize().catch(this.reportSyncFailure);
    return true;
  }
  private checkPendingApproval() {
    const { session } = useVault.getState();
    if (!session || session.approved) return false;
    this.actions().checkApproval().catch(this.reportSyncFailure);
    return true;
  }
  private async syncCursor(workspaceId?: string) {
    return Number(
      (await db.meta.get(workspaceId ? `cursor:${workspaceId}` : "cursor"))?.value ?? 0,
    );
  }
  private async confirmedHead(vaultIds: string[]) {
    const heads = await db.meta.bulkGet(vaultIds.map((id) => `sync-head:${id}`));
    return Math.max(0, ...heads.map((head) => Number(head?.value ?? 0)));
  }
  syncHint = async (cursor: number, workspaceId?: string) => {
    const epoch = this.runtime.generation;
    if (cursor <= (await this.syncCursor(workspaceId))) return;
    if (this.actions().isOpenGeneration(epoch)) this.syncInBackground({ work: { cursor } });
  };
  private async localMetadata(workspaceId?: string) {
    const [keyVersion, bundle, list] = await Promise.all([
      db.meta.get("keyVersion"),
      db.bundle(),
      this.actions().cachedWorkspaces(),
    ]);
    const scope = workspaceId ? [workspaceId] : (bundle?.vaults ?? []).map((entry) => entry.id);
    const [keys, workspaces, head] = await Promise.all([
      syncFingerprint([Number(keyVersion?.value ?? 0), bundle]),
      workspaceFingerprint(list),
      this.confirmedHead(scope),
    ]);
    return { keys, workspaces, head };
  }
  syncStatus = async (status: SyncStatus, workspaceId?: string) => {
    const epoch = this.runtime.generation;
    const [cursor, metadata, pending, pendingName] = await Promise.all([
      this.syncCursor(workspaceId),
      this.localMetadata(workspaceId),
      db.queue.count(),
      db.meta.get("workspaceNamePending"),
    ]);
    if (!this.actions().isOpenGeneration(epoch)) return;
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces: metadata.workspaces !== status.workspaces || !!pendingName,
      pull: status.cursor < Math.max(cursor, metadata.head),
      cursor: status.cursor > cursor ? status.cursor : undefined,
    };
    if (pending || Object.values(work).some(Boolean)) this.syncInBackground({ work });
  };
  syncNow = (): Promise<void> => {
    if (navigator.onLine) window.dispatchEvent(new Event("veylo:flush"));
    return this.sync(fullSync);
  };
  private sync = (work: SyncWork): Promise<void> => {
    const state = useVault.getState();
    if (!state.session?.approved || this.runtime.changingWorkspace) return Promise.resolve();
    if (state.pendingKeys && state.phase === "open") return Promise.resolve();
    this.request(work);
    if (this.runtime.syncDone) {
      this.runtime.syncAgain = true;
      return this.runtime.syncDone;
    }
    if (!navigator.onLine)
      return Promise.reject(
        new TypeError("オフラインです。オンラインに戻ってから同期してください"),
      );
    this.runtime.syncDone = this.runSync().then(
      () => {
        this.runtime.syncDone = undefined;
        if (this.shouldSyncAgain()) return this.sync({});
        return;
      },
      (error: unknown) => {
        this.runtime.syncDone = undefined;
        throw error;
      },
    );
    return this.runtime.syncDone;
  };
  private request(work: SyncWork) {
    const pending = this.requested;
    this.requested = {
      keys: pending.keys || work.keys,
      workspaces: pending.workspaces || work.workspaces,
      pull: pending.pull || work.pull,
      cursor: Math.max(pending.cursor ?? 0, work.cursor ?? 0),
    };
  }
  shouldSyncAgain = () => {
    const state = useVault.getState();
    return (
      this.runtime.syncAgain &&
      state.session?.approved &&
      navigator.onLine &&
      !this.runtime.changingWorkspace
    );
  };
  syncIteration = async (work: SyncWork) => {
    this.runtime.syncAgain = false;
    await this.runtime.writes;
    if (work.keys) await this.actions().connectKeys();
    if (!useVault.getState().session) return false;
    if (useVault.getState().phase !== "open") {
      set({ syncStatus: "保管庫を解除して同期してください" });
      return false;
    }
    if (work.workspaces) await this.actions().loadWorkspaces(true);
    const currentVaultId = requireValue(this.actions().notesVault()).id;
    const workspaces = await this.actions().cachedWorkspaces();
    const pendingVaultIds = (await db.queue.toArray()).map((m) => m.item.vaultId);
    const workspaceId = workspaces.find((entry) => entry.id === currentVaultId && entry.access)?.id;
    const pull = work.pull || (work.cursor ?? 0) > (await this.syncCursor(workspaceId));
    for (const vaultId of new Set([currentVaultId, ...pendingVaultIds]))
      await this.syncVault(vaultId, currentVaultId, workspaces, pull);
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
  syncVault = async (
    vaultId: string,
    currentVaultId: string,
    workspaces: Workspace[],
    pull: boolean,
  ) => {
    const shared = workspaces.find((w) => w.id === vaultId && w.access && !w.revoked);
    if (vaultId !== requireValue(this.actions().personalVault()).id && !shared) return;
    const version = shared
      ? (shared.keyVersion ?? 1)
      : requireValue(this.actions().personalVault()).keyVersion;
    const writable = shared?.role !== "viewer";
    if (writable) await this.prepareWrites(vaultId, version);
    await synchronize(
      db,
      this.workspaceTransport(shared?.id, pull, writable, vaultId === currentVaultId),
      vaultId,
      this.validateSyncItem,
    );
    if (vaultId === currentVaultId) await this.refreshSyncedWorkspace(writable);
  };
  private async refreshSyncedWorkspace(writable: boolean) {
    if (writable) await this.mergeConflicts();
    await this.runtime.writes;
    if (useVault.getState().phase === "open") await this.actions().refresh();
  }
  private async prepareWrites(vaultId: string, version: number) {
    await this.upgradeQueuedItems(vaultId, version);
    for (const row of await db.attachments
      .where("uploaded")
      .equals(0)
      .filter((r) => r.asset.vaultId === vaultId)
      .toArray())
      await this.uploadPendingAttachment(row, vaultId, version);
  }
  private workspaceTransport(
    workspaceId: string | undefined,
    pull: boolean,
    writable: boolean,
    current: boolean,
  ): NonNullable<Parameters<typeof synchronize>[1]> {
    return {
      pull: pull ? this.pullVault(workspaceId) : undefined,
      push: writable
        ? (mutation) =>
            current && this.runtime.socket ? this.runtime.socket.push(mutation) : api.push(mutation)
        : undefined,
    };
  }
  private pullVault(workspaceId?: string) {
    if (!workspaceId) return api.pull;
    return async (cursor: number) =>
      pullSchema.parse(await request(`/sync?workspace=${workspaceId}&cursor=${cursor}`));
  }
  private validateSyncItem = (item: EncryptedItem) => {
    const { bundle, workspaces } = useVault.getState();
    const vault = bundle?.vaults.find((entry) => entry.id === item.vaultId);
    const workspace = workspaces.find((entry) => entry.id === item.vaultId);
    const version = vault?.keyVersion ?? (workspace && (workspace.keyVersion ?? 1));
    if (version !== undefined && item.keyVersion > version)
      throw new ApiError(422, { error: "KEY_REFRESH_REQUIRED" });
    return this.actions().validateIncomingItem(item, true);
  };
  private async runIteration() {
    const work = this.requested;
    this.requested = {};
    try {
      return await this.syncWithMetadataRetry(work);
    } catch (error) {
      this.request(work);
      throw error;
    }
  }
  private async syncWithMetadataRetry(work: SyncWork) {
    try {
      return await this.syncIteration(work);
    } catch (error) {
      if (!shouldRefreshWorkspaceMetadata(error)) throw error;
      if (work.keys && work.workspaces) throw error;
      this.request(fullSync);
      const pending = this.requested;
      this.requested = {};
      return this.syncIteration(pending).catch((failure: unknown) => {
        this.request(pending);
        throw failure;
      });
    }
  }
  runSync = async () => {
    set({ syncStatus: "同期しています…" });
    try {
      do {
        if (!(await this.runIteration())) return;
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
