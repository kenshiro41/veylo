import { reportFrontendException } from "@/application/observability/error-tracking.client";
import type { VaultSocket } from "@/application/sync/page-socket.client";
import {
  hasPendingSyncWork,
  mergeSyncWork,
  type SyncWork,
} from "@/application/sync/sync-work.client";
import { VaultStream } from "@/application/sync/vault-stream.client";
import { VaultSyncConflicts } from "@/application/sync/vault-sync-conflicts.client";
import { VaultSyncStatus, selectedPageId } from "@/application/sync/vault-sync-status.client";
import { VaultSyncTransport } from "@/application/sync/vault-sync-transport.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError } from "@/application/vault-core.client";
import {
  type VaultRuntime,
  db,
  useVault,
  isWorkspaceReadOnly,
} from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";
import { type Session, type Workspace, requireValue, isRecord } from "@veylo/shared";
import { withSyncLock } from "@veylo/sync";

const set = useVault.setState;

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
  private stream: VaultStream;
  private status: VaultSyncStatus;
  mergeConflictPage: VaultSyncConflicts["mergeConflictPage"];
  mergeConflict: VaultSyncConflicts["mergeConflict"];
  mergeConflicts: VaultSyncConflicts["mergeConflicts"];
  syncHint: VaultSyncStatus["syncHint"];
  syncStatus: VaultSyncStatus["syncStatus"];
  syncSelection: VaultSyncStatus["syncSelection"];
  syncUpdate: VaultSyncStatus["syncUpdate"];
  syncForBackup: VaultSyncTransport["syncForBackup"];
  upgradeQueuedItems: VaultSyncTransport["upgradeQueuedItems"];
  uploadPendingAttachment: VaultSyncTransport["uploadPendingAttachment"];
  syncVault: VaultSyncTransport["syncVault"];

  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {
    const conflicts = new VaultSyncConflicts(runtime, actions, (work) => this.request(work));
    this.status = new VaultSyncStatus(runtime, actions, this.syncInBackground);
    const transport = new VaultSyncTransport(runtime, actions);
    this.stream = new VaultStream(
      runtime,
      (item) => transport.validateSyncItem(item),
      (error) => this.actions().report(error),
    );
    this.mergeConflictPage = conflicts.mergeConflictPage;
    this.mergeConflict = conflicts.mergeConflict;
    this.mergeConflicts = conflicts.mergeConflicts;
    this.syncHint = this.status.syncHint;
    this.syncStatus = this.status.syncStatus;
    this.syncSelection = this.status.syncSelection;
    this.syncUpdate = this.status.syncUpdate;
    this.syncForBackup = transport.syncForBackup;
    this.upgradeQueuedItems = transport.upgradeQueuedItems;
    this.uploadPendingAttachment = transport.uploadPendingAttachment;
    this.syncVault = transport.syncVault;
  }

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

  hydratePages = async (ids: string[]) => {
    const uncached = ids.filter((id) => useVault.getState().uncachedPages.has(id));
    if (!uncached.length) return;
    if (!this.runtime.socket) throw new Error("ページ本文を読み込んでから操作してください");
    await this.sync({ hydrate: uncached });
    if (uncached.some((id) => useVault.getState().uncachedPages.has(id)))
      throw new Error("ページ本文を読み込んでから操作してください");
  };

  hasPendingSync = () => hasPendingSyncWork(this.requested);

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
    this.requested = mergeSyncWork(this.requested, work);
  }

  shouldSyncAgain = () => {
    const state = useVault.getState();
    return (
      this.runtime.syncAgain &&
      state.session?.approved &&
      !state.approvalRequest &&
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

  private isVaultOpenForSync() {
    const { phase, approvalRequest } = useVault.getState();
    return phase === "open" && !approvalRequest;
  }

  private assertOpenSyncScope(lockEpoch: number, epoch?: number) {
    if (
      lockEpoch !== this.runtime.lockGeneration ||
      !this.isVaultOpenForSync() ||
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
    if (!this.isVaultOpenForSync()) {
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
    const legacyPull = (work.cursor ?? 0) > (await this.status.syncCursor(workspaceId));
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

  private async refreshSyncedWorkspace(writable: boolean) {
    if (writable) await this.mergeConflicts();
    await this.runtime.writes.catch(() => {});
    if (useVault.getState().phase === "open") await this.actions().refresh();
  }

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
