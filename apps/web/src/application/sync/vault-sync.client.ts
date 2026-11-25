import {
  recordSchema,
  type EncryptedItem,
  type Session,
  type SyncStatus,
  type Workspace,
  type Attachment,
  idSchema,
  requireValue,
  attachmentSchema,
  syncFingerprint,
  workspaceFingerprint,
  isRecord,
  type StreamUpdate,
} from "@veylo/shared";
import { type VaultRuntime, db, useVault, isWorkspaceReadOnly } from "../vault-state.client";
import { type VaultActions } from "../vault-actions.client";
import { type PageDocument } from "../pages/page-crdt.client";
import { type LocalItem, type Conflict } from "@veylo/storage";
import {
  type Unlocked,
  decryptItem,
  itemKey,
  encryptAttachment,
  decryptAttachment,
} from "@veylo/crypto";
import { synchronize, withSyncLock } from "@veylo/sync";
import { api, ApiError } from "@veylo/api-client";
import { isDeviceRevokedError } from "../vault-core.client";
import { VaultStream, encryptPage, navigationCursor, pageVersion } from "./vault-stream.client";
import type { VaultSocket } from "./page-socket.client";
import { reportFrontendException } from "../observability/error-tracking.client";
const set = useVault.setState;
type SyncWork = {
  keys?: boolean;
  workspaces?: boolean;
  workspaceList?: Workspace[];
  pull?: boolean;
  push?: boolean;
  cursor?: number;
  page?: boolean;
  hydrate?: string[];
  updates?: { vaultId: string; update: StreamUpdate }[];
};
const fullSync = { keys: true, workspaces: true, pull: true };
function selectedPageId(selected: string | null): string | null {
  return selected && idSchema.safeParse(selected).success ? selected : null;
}
function shouldRefreshWorkspaceMetadata(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  return (
    [404, 422].includes(error.status) ||
    (error.status === 403 && isRecord(error.data) && error.data.error === "WORKSPACE_READ_ONLY")
  );
}
function pageStatusChanged(status: SyncStatus, selected: string | null, version: number) {
  return (status.page?.id ?? null) !== selected || (status.page?.version ?? 0) !== version;
}
async function reportedWorkspaces(status: SyncStatus, pendingName: unknown) {
  if (!status.workspaceList || pendingName) return;
  if ((await workspaceFingerprint(status.workspaceList)) !== status.workspaces)
    throw new Error("ワークスペースの同期応答が一致しません");
  return status.workspaceList;
}
export class VaultSync {
  private requested: SyncWork = {};
  private stream: VaultStream;
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {
    this.stream = new VaultStream(
      runtime,
      (item) => this.validateSyncItem(item),
      (error) => this.actions().report(error),
    );
  }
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
  reportSyncFailure = (error: unknown) => {
    if (useVault.getState().session) set({ syncStatus: "同期を再試行します" }); // Network failures keep the outbox and use the retry indicator; other failures need a notice.
    if (!(error instanceof TypeError)) {
      reportFrontendException(error, { category: "sync", operation: "sync_pull" });
      this.actions().report(error);
    }
  };
  syncInBackground = ({
    ifIdle = false,
    work = fullSync,
  }: { ifIdle?: boolean; work?: SyncWork } = {}) => {
    if (ifIdle && this.runtime.syncDone) return;
    this.sync(work).catch(this.reportSyncFailure);
  };
  pollSync = () => {
    if (this.retryInitialization()) return;
    if (useVault.getState().session?.approved === false) return;
    if (!this.runtime.socket?.ready) this.syncInBackground({ ifIdle: true });
  };
  private resumePendingDevice() {
    if (!this.runtime.deviceSocket?.resume()) this.checkPendingApproval();
  }
  private resumeOpenSockets(phase: string, session: Session | null) {
    if (phase === "open" && session?.approved) this.runtime.deviceSocket?.resume();
    if (!this.runtime.socket?.resume()) this.syncInBackground();
  }
  resumeSync = () => {
    if (this.retryInitialization()) return;
    const { phase, bundle, session } = useVault.getState();
    if (session && !session.approved) {
      this.resumePendingDevice();
      return;
    }
    if (phase === "locked" && bundle) return;
    this.resumeOpenSockets(phase, session);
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
  syncHint = async (cursor: number, workspaceId?: string) => {
    const epoch = this.runtime.generation;
    if (cursor <= (await this.syncCursor(workspaceId))) return;
    if (this.actions().isOpenGeneration(epoch)) this.syncInBackground({ work: { cursor } });
  };
  private async localMetadata() {
    const [keyVersion, bundle, list] = await Promise.all([
      db.meta.get("keyVersion"),
      db.bundle(),
      this.actions().cachedWorkspaces(),
    ]);
    const [keys, workspaces] = await Promise.all([
      syncFingerprint([Number(keyVersion?.value ?? 0), bundle]),
      workspaceFingerprint(list),
    ]);
    return { keys, workspaces };
  }
  syncStatus = async (status: SyncStatus, vaultId: string, workspaceId?: string) => {
    if (!status.selective) return this.syncLegacyStatus(status, workspaceId);
    const epoch = this.runtime.generation;
    const selected = selectedPageId(useVault.getState().selected);
    const [cursor, metadata, pending, pendingName, version] = await Promise.all([
      navigationCursor(vaultId),
      this.localMetadata(),
      db.queue.count(),
      db.meta.get("workspaceNamePending"),
      selected ? pageVersion(vaultId, selected) : 0,
    ]);
    if (!this.actions().isOpenGeneration(epoch)) return;
    const workspaces = metadata.workspaces !== status.workspaces || !!pendingName;
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces,
      pull: status.cursor !== cursor,
      page: pageStatusChanged(status, selected, version),
    };
    if (pending || Object.values(work).some(Boolean)) {
      const workspaceList = await reportedWorkspaces(status, pendingName);
      if (this.actions().isOpenGeneration(epoch))
        this.syncInBackground({ work: { ...work, workspaceList } });
    }
  };
  private async syncLegacyStatus(status: SyncStatus, workspaceId?: string) {
    const epoch = this.runtime.generation;
    const [cursor, metadata, pending, pendingName, bundle] = await Promise.all([
      this.syncCursor(workspaceId),
      this.localMetadata(),
      db.queue.count(),
      db.meta.get("workspaceNamePending"),
      db.bundle(),
    ]);
    const ids = workspaceId ? [workspaceId] : (bundle?.vaults ?? []).map(({ id }) => id);
    const heads = await db.meta.bulkGet(ids.map((id) => `sync-head:${id}`));
    if (!this.actions().isOpenGeneration(epoch)) return;
    const head = Math.max(cursor, ...heads.map((row) => Number(row?.value ?? 0)));
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces: metadata.workspaces !== status.workspaces || !!pendingName,
      pull: status.cursor < head,
      cursor: status.cursor > cursor ? status.cursor : undefined,
    };
    if (pending || Object.values(work).some(Boolean)) this.syncInBackground({ work });
  }
  syncSelection = () => this.syncInBackground({ work: { page: true } });
  syncUpdate = (update: StreamUpdate, vaultId: string) =>
    this.syncInBackground({ work: { updates: [{ vaultId, update }] } });
  hydratePages = async (ids: string[]) => {
    const uncached = ids.filter((id) => useVault.getState().uncachedPages.has(id));
    if (!uncached.length) return;
    if (!this.runtime.socket) throw new Error("ページ本文を読み込んでから操作してください");
    await this.sync({ hydrate: uncached });
    if (uncached.some((id) => useVault.getState().uncachedPages.has(id)))
      throw new Error("ページ本文を読み込んでから操作してください");
  };
  syncForBackup = async () => {
    if (!navigator.onLine || !this.runtime.socket) return;
    await this.runtime.syncDone?.catch(() => {});
    const epoch = this.runtime.generation;
    this.actions().assertOpenGeneration(epoch);
    const workspaces = await this.actions().cachedWorkspaces();
    for (const { id, access, revoked } of workspaces) {
      if (revoked) continue;
      this.actions().assertOpenGeneration(epoch);
      await synchronize(
        db,
        { pull: this.pullVault(access ? id : undefined) },
        id,
        this.validateSyncItem,
      );
    }
  };
  hasPendingSync = () => {
    const work = this.requested;
    return Boolean(
      work.keys ||
      work.workspaces ||
      work.pull ||
      work.push ||
      work.cursor ||
      work.page ||
      work.hydrate?.length ||
      work.updates?.length,
    );
  };
  resetSyncQueue = () => {
    this.requested = {};
    this.runtime.syncAgain = false;
  };
  syncNow = (): Promise<void> => {
    if (navigator.onLine) window.dispatchEvent(new Event("veylo:flush"));
    return this.sync(fullSync);
  };
  private sync = (work: SyncWork): Promise<void> => {
    const state = useVault.getState();
    if (!state.session?.approved) return Promise.resolve();
    if (state.pendingKeys && state.phase === "open") return Promise.resolve();
    this.request(work);
    if (this.runtime.changingWorkspace) return Promise.resolve();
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
    const updates = [...(pending.updates ?? []), ...(work.updates ?? [])];
    this.requested = {
      ...this.mergeMetadataWork(pending, work),
      ...this.mergeStreamWork(pending, work, updates.length > 100),
      updates: updates.slice(-100),
    };
  }
  private mergeStreamWork(pending: SyncWork, work: SyncWork, overflow: boolean) {
    return {
      pull: pending.pull || work.pull || overflow,
      push: pending.push || work.push,
      cursor: Math.max(pending.cursor ?? 0, work.cursor ?? 0),
      page: pending.page || work.page,
      hydrate: [...new Set([...(pending.hydrate ?? []), ...(work.hydrate ?? [])])],
    };
  }
  private mergeMetadataWork(pending: SyncWork, work: SyncWork) {
    return {
      keys: pending.keys || work.keys,
      workspaces: pending.workspaces || work.workspaces,
      workspaceList: work.workspaces ? work.workspaceList : pending.workspaceList,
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
  private isSameApprovedSession(session: Session | null) {
    const current = useVault.getState().session;
    return Boolean(
      session &&
      current?.approved &&
      current.userId === session.userId &&
      current.deviceId === session.deviceId,
    );
  }
  private assertOpenSyncScope(lockEpoch: number, epoch?: number) {
    if (
      lockEpoch !== this.runtime.lockGeneration ||
      useVault.getState().phase !== "open" ||
      (epoch !== undefined && epoch !== this.runtime.generation)
    )
      throw new Error("保管庫はロックされています");
  }
  syncIteration = async (
    work: SyncWork,
    lockEpoch = this.runtime.lockGeneration,
    session: Session | null = useVault.getState().session,
  ) => {
    this.runtime.syncAgain = false;
    await this.runtime.writes.catch(() => {});
    if (work.keys) await this.actions().connectKeys();
    if (!this.isSameApprovedSession(session)) return false;
    if (useVault.getState().phase !== "open") {
      if (lockEpoch !== this.runtime.lockGeneration && !useVault.getState().pendingKeys)
        throw new Error("保管庫はロックされています");
      set({ syncStatus: "保管庫を解除して同期してください" });
      return false;
    }
    if (work.workspaces) await this.actions().loadWorkspaces(true, work.workspaceList);
    if (!this.isSameApprovedSession(session)) return false;
    this.assertOpenSyncScope(lockEpoch);
    await this.syncOpenVault(work, lockEpoch, session);
    return true;
  };
  private async pendingSyncVaultIds(currentVaultId: string) {
    const pendingVaultIds = (await db.queue.toArray()).map((m) => m.item.vaultId);
    const pendingAttachmentVaultIds = (
      await db.attachments.where("uploaded").equals(0).toArray()
    ).map((r) => r.asset.vaultId);
    return new Set([currentVaultId, ...pendingVaultIds, ...pendingAttachmentVaultIds]);
  }
  private absorbSocketUpdates(work: SyncWork, vaultId: string): SyncWork {
    const queued = this.requested.updates ?? [];
    const sameVault = queued.filter((entry) => entry.vaultId === vaultId);
    if (!sameVault.length) return work;
    const remaining = queued.filter((entry) => entry.vaultId !== vaultId);
    this.requested = {
      ...this.requested,
      updates: remaining.length ? remaining : undefined,
    };
    if (!this.hasPendingSync()) this.runtime.syncAgain = false;
    return { ...work, updates: [...(work.updates ?? []), ...sameVault] };
  }
  private async syncOpenVault(work: SyncWork, lockEpoch: number, session: Session | null) {
    const scope = { lockEpoch, epoch: this.runtime.generation, session };
    const currentVaultId = requireValue(this.actions().notesVault()).id;
    const workspaces = await this.actions().cachedWorkspaces();
    const workspaceId = workspaces.find((entry) => entry.id === currentVaultId && entry.access)?.id;
    const socket = this.runtime.socket?.selective ? this.runtime.socket : undefined;
    const legacyPull = (work.cursor ?? 0) > (await this.syncCursor(workspaceId));
    const pull = legacyPull || (!socket && work.pull === true);
    await this.syncVaults(currentVaultId, workspaces, pull, scope);
    if (!this.isSameApprovedSession(session)) return;
    this.assertOpenSyncScope(lockEpoch, scope.epoch);
    if (!socket) return this.refreshSyncedWorkspace(!isWorkspaceReadOnly(useVault.getState()));
    if (socket === this.runtime.socket) {
      const streamWork = this.absorbSocketUpdates(work, currentVaultId);
      await this.syncStreams(socket, streamWork, currentVaultId, scope.epoch);
    }
  }
  private async syncVaults(
    currentVaultId: string,
    workspaces: Workspace[],
    pull: boolean,
    scope: { lockEpoch: number; epoch: number; session: Session | null },
  ) {
    for (const vaultId of await this.pendingSyncVaultIds(currentVaultId)) {
      if (!this.isSameApprovedSession(scope.session)) return;
      this.assertOpenSyncScope(scope.lockEpoch, scope.epoch);
      await this.syncVault(vaultId, currentVaultId, workspaces, pull);
    }
  }
  private async catchUpStreams(socket: VaultSocket, work: SyncWork, vaultId: string) {
    const selected = selectedPageId(useVault.getState().selected);
    const updates = (work.updates ?? [])
      .filter((entry) => entry.vaultId === vaultId)
      .map((entry) => entry.update);
    const live = await this.stream.live(updates, vaultId, selected);
    const pull = work.pull || live.navigation;
    if (pull) await this.stream.catchUp(socket, vaultId);
    const nextSelected = selectedPageId(useVault.getState().selected);
    if ((pull && nextSelected !== null) || work.page || live.page)
      await this.stream.catchUp(socket, vaultId, nextSelected, true);
    for (const id of work.hydrate ?? []) await this.stream.catchUp(socket, vaultId, id);
  }
  private async syncStreams(socket: VaultSocket, work: SyncWork, vaultId: string, epoch: number) {
    await withSyncLock(async () => {
      if (!this.actions().isOpenGeneration(epoch)) return;
      await this.catchUpStreams(socket, work, vaultId);
    });
    if (this.actions().isOpenGeneration(epoch))
      await this.refreshSyncedWorkspace(!isWorkspaceReadOnly(useVault.getState()));
  }
  upgradeQueuedItems = async (vaultId: string, version: number) => {
    const upgrade = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        const epoch = this.runtime.generation;
        for (const queued of await db.queue.toArray()) {
          if (queued.item.vaultId !== vaultId || queued.item.keyVersion === version) continue;
          if (queued.item.keyVersion > version)
            throw new Error("鍵バージョンの巻き戻しを検出しました");
          await this.actions().validateIncomingItem(queued.item);
          const value = await decryptItem(itemKey(this.runtime.keys, queued.item), queued.item);
          const item = await encryptPage(
            requireValue(this.runtime.keys.get(vaultId)),
            { vaultId, keyVersion: version, id: queued.item.id, deleted: queued.item.deleted },
            value,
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
        const existing = await api.v1.files.get(row.id);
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
    await api.v1.files.put(row.id, asset);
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
  };
  private async refreshSyncedWorkspace(writable: boolean) {
    if (writable) await this.mergeConflicts();
    await this.runtime.writes.catch(() => {});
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
            current && this.runtime.socket
              ? this.runtime.socket.push(mutation)
              : api.v1.sync.push(mutation)
        : undefined,
    };
  }
  private pullVault(workspaceId?: string) {
    if (!workspaceId) return api.v1.sync.pull;
    return (cursor: number) => api.v1.sync.pull(cursor, workspaceId);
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
  private shouldRequeueOnError(error: unknown, lockEpoch: number, session: Session | null) {
    if (error instanceof ApiError && error.status === 401) return false;
    return (
      this.isSameApprovedSession(session) &&
      lockEpoch === this.runtime.lockGeneration &&
      useVault.getState().phase === "open"
    );
  }
  private throwIfLockedMidSync(error: unknown, lockEpoch: number) {
    if (
      !(error instanceof ApiError && error.status === 401) &&
      lockEpoch !== this.runtime.lockGeneration &&
      !useVault.getState().pendingKeys
    )
      throw new Error("保管庫はロックされています", { cause: error });
  }
  private async runIteration(lockEpoch: number, session: Session | null) {
    let work = this.requested;
    this.requested = {};
    try {
      try {
        return await this.syncIteration(work, lockEpoch, session);
      } catch (error) {
        if (!shouldRefreshWorkspaceMetadata(error) || (work.keys && work.workspaces)) throw error;
        work = { ...work, ...fullSync, workspaceList: undefined };
        return await this.syncIteration(work, lockEpoch, session);
      }
    } catch (error) {
      this.throwIfLockedMidSync(error, lockEpoch);
      if (this.shouldRequeueOnError(error, lockEpoch, session)) this.request(work);
      throw error;
    }
  }
  private async publishSyncResult(lockEpoch: number, session: Session | null) {
    if (
      !this.isSameApprovedSession(session) ||
      lockEpoch !== this.runtime.lockGeneration ||
      useVault.getState().phase !== "open"
    )
      return;
    const [unverified, pending, conflicts] = await Promise.all([
      db.meta.where("key").startsWithAnyOf("unverified:", "unverified-navigation:").count(),
      this.actions().pendingCount(),
      this.actions().conflictCount(),
    ]);
    if (
      !this.isSameApprovedSession(session) ||
      lockEpoch !== this.runtime.lockGeneration ||
      useVault.getState().phase !== "open"
    )
      return;
    set({
      syncStatus: unverified ? "未認証の更新があります。所有者に確認してください" : "同期済み",
      pending,
      conflicts,
    });
  }
  runSync = async () => {
    const session = useVault.getState().session;
    const lockEpoch = this.runtime.lockGeneration;
    set({ syncStatus: "同期しています…" });
    try {
      do {
        if (!(await this.runIteration(lockEpoch, session))) return;
      } while (this.shouldSyncAgain());
      await this.publishSyncResult(lockEpoch, session);
    } catch (e) {
      if (isDeviceRevokedError(e)) {
        if (this.isSameApprovedSession(session)) await this.actions().lockRevokedDevice(true);
      } else if (e instanceof ApiError && e.status === 401) {
        this.actions().clearCloudSession();
      } else if (this.isSameApprovedSession(session) && lockEpoch === this.runtime.lockGeneration) {
        set({ syncStatus: "同期を再試行します" });
      }
      throw e;
    }
  };
}
