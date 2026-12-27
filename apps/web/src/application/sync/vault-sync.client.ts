import { reportFrontendException } from "@/application/observability/error-tracking.client";
import type { VaultSocket } from "@/application/sync/page-socket.client";
import { pqNotesKey } from "@/application/sync/pq-notes.client";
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
import { type VaultRuntime, useVault, isWorkspaceReadOnly } from "@/application/vault-state.client";
import { preservePendingWorkspaces } from "@/application/workspaces/workspace-list.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
import { type Session, type Workspace, PQ_REVIEW, requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { withSyncLock } from "@veylo/sync";

const set = useVault.setState;

const fullSync = { keys: true, workspaces: true, pull: true };
function shouldRefreshWorkspaceMetadata(error: unknown) {
  return (
    (error instanceof ApiError && [404, 422].includes(error.status)) ||
    isApiErrorCode(error, "WORKSPACE_READ_ONLY", 403)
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
      (vaultId, event, metadata) =>
        this.actions().cacheVerifiedNavigation(vaultId, event, metadata),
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
    if (this.requested.verifySession || !this.runtime.socket?.ready) {
      this.syncInBackground({ ifIdle: true });
    }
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

  hydratePages = async (ids: string[], source: "visible" | "trash" = "visible") => {
    // Tombstones are excluded from the visible uncachedPages projection.
    if (source === "trash") return this.sync({ hydrate: ids });
    const uncached = ids.filter((id) => useVault.getState().uncachedPages.has(id));
    if (!uncached.length) return;
    if (!this.runtime.socket) throw new Error("ページ本文を読み込んでから操作してください");
    await this.sync({ hydrate: uncached });
    if (uncached.some((id) => useVault.getState().uncachedPages.has(id))) {
      throw new Error("ページ本文を読み込んでから操作してください");
    }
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
    if (!navigator.onLine) {
      return Promise.reject(
        new TypeError("オフラインです。オンラインに戻ってから同期してください"),
      );
    }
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

  private async prepareSyncSession(
    work: SyncWork,
    lockEpoch: number,
    session: Session | null,
    accountEpoch: number,
  ) {
    this.runtime.syncAgain = false;
    await this.runtime.writes.catch(() => {});
    if (!this.status.isSameApprovedSession(session, accountEpoch)) return false;
    if (work.verifySession) {
      await this.status.verifySession(work, session);
      if (!this.status.isSameApprovedSession(session, accountEpoch)) return false;
    }
    if (work.keys) await this.actions().connectKeys();
    if (!this.status.isSameApprovedSession(session, accountEpoch)) return false;
    if (!this.status.isVaultOpenForSync()) {
      if (lockEpoch !== this.runtime.lockGeneration && !useVault.getState().pendingKeys) {
        throw new Error("保管庫はロックされています");
      }
      set({ syncStatus: "保管庫を解除して同期してください" });
      return false;
    }
    return true;
  }

  syncIteration = async (
    work: SyncWork,
    lockEpoch = this.runtime.lockGeneration,
    session: Session | null = useVault.getState().session,
    accountEpoch = this.runtime.accountGeneration,
  ) => {
    if (!(await this.prepareSyncSession(work, lockEpoch, session, accountEpoch))) return false;
    if (work.workspaces) await this.actions().loadWorkspaces(true, work.workspaceList);
    if (!this.status.isSameApprovedSession(session, accountEpoch)) return false;
    this.status.assertOpenSyncScope(lockEpoch);
    const epoch = this.runtime.generation;
    try {
      await this.syncOpenVault(work, lockEpoch, session, accountEpoch);
    } catch (error) {
      // A committed batch may have advanced its cursor before its IDs reached refresh.
      // Only a successful full refresh can restore the incremental baseline.
      if (this.isActiveOpenScope(epoch, accountEpoch)) this.runtime.loadedGeneration = -1;
      throw error;
    }
    return true;
  };

  private async pendingSyncVaultIds(store: LocalStore, currentVaultId: string) {
    const pendingVaultIds = (await store.queue.toArray()).map((m) => m.item.vaultId);
    const pendingAttachmentVaultIds = (
      await store.attachments.where("uploaded").equals(0).toArray()
    ).map((r) => r.asset.vaultId);
    const personal = PQ_REVIEW && this.actions().personalVault()?.id;
    if (personal && (await store.meta.get(pqNotesKey(personal)))) pendingVaultIds.push(personal);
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

  private async shouldPullWorkspace(
    work: SyncWork,
    workspaces: Workspace[],
    currentVaultId: string,
    hasSocket: boolean,
  ) {
    if (!hasSocket && work.pull) return true;
    const workspaceId = workspaces.find((entry) => entry.id === currentVaultId && entry.access)?.id;
    return (work.cursor ?? 0) > (await this.status.syncCursor(workspaceId));
  }

  private async syncOpenVault(
    work: SyncWork,
    lockEpoch: number,
    session: Session | null,
    accountEpoch = this.runtime.accountGeneration,
  ) {
    const store = this.runtime.requireStore(session?.userId);
    const scope = { lockEpoch, epoch: this.runtime.generation, accountEpoch, session };
    const currentVaultId = requireValue(this.actions().notesVault()).id;
    const cached = await this.actions().cachedWorkspaces(store);
    const workspaces = preservePendingWorkspaces(cached, useVault.getState().workspaces);
    const socket = this.runtime.socket?.selective ? this.runtime.socket : undefined;
    const pull = await this.shouldPullWorkspace(work, workspaces, currentVaultId, Boolean(socket));
    const changedIds = await this.syncVaults({ store, currentVaultId, workspaces, pull }, scope);
    if (!this.status.isSameApprovedSession(session, accountEpoch)) return;
    this.status.assertOpenSyncScope(lockEpoch, scope.epoch);
    if (workspaces.some(({ id, keyPending }) => id === currentVaultId && keyPending)) return;
    if (!socket || socket !== this.runtime.socket) {
      return this.refreshSyncedWorkspace(scope, changedIds);
    }
    await this.syncStreams(socket, this.absorbSocketUpdates(work, currentVaultId), currentVaultId, {
      ...scope,
      changedIds,
    });
  }

  private async syncVaults(
    target: {
      store: LocalStore;
      currentVaultId: string;
      workspaces: Workspace[];
      pull: boolean;
    },
    scope: { lockEpoch: number; epoch: number; accountEpoch: number; session: Session | null },
  ) {
    const changedIds = new Set<string>();
    for (const vaultId of await this.pendingSyncVaultIds(target.store, target.currentVaultId)) {
      if (!this.status.isSameApprovedSession(scope.session, scope.accountEpoch)) return changedIds;
      this.status.assertOpenSyncScope(scope.lockEpoch, scope.epoch);
      const ids = await this.syncVault(vaultId, target, () => {
        this.status.assertOpenSyncScope(scope.lockEpoch, scope.epoch);
        if (!this.status.isSameApprovedSession(scope.session, scope.accountEpoch)) {
          throw new Error("アカウントが変更されました");
        }
      });
      if (vaultId === target.currentVaultId) {
        for (const id of ids) changedIds.add(id);
      }
    }
    return changedIds;
  }

  private async addStreamIds(target: Set<string>, promise: Promise<Set<string>>) {
    for (const id of await promise) target.add(id);
  }

  private async catchUpStreams(socket: VaultSocket, work: SyncWork, vaultId: string) {
    const selected = selectedPageId(useVault.getState().selected);
    const updates = (work.updates ?? [])
      .filter((entry) => entry.vaultId === vaultId)
      .map((entry) => entry.update);
    const live = await this.stream.live(updates, vaultId, selected);
    const changedIds = new Set(live.changedIds);
    const pull = work.pull || live.navigation;
    if (pull) await this.addStreamIds(changedIds, this.stream.catchUp(socket, vaultId));
    const nextSelected = selectedPageId(useVault.getState().selected);
    if ((pull && nextSelected !== null) || work.page || live.page) {
      await this.addStreamIds(changedIds, this.stream.catchUp(socket, vaultId, nextSelected, true));
    }
    for (const id of work.hydrate ?? []) {
      await this.addStreamIds(changedIds, this.stream.catchUp(socket, vaultId, id));
    }
    return changedIds;
  }

  private isActiveOpenScope(epoch: number, accountEpoch: number) {
    return (
      this.actions().isOpenGeneration(epoch) && accountEpoch === this.runtime.accountGeneration
    );
  }

  private async syncStreams(
    socket: VaultSocket,
    work: SyncWork,
    vaultId: string,
    scope: { epoch: number; accountEpoch: number; changedIds: Set<string> },
  ) {
    let streamIds = new Set<string>();
    await withSyncLock(async () => {
      if (!this.isActiveOpenScope(scope.epoch, scope.accountEpoch)) return;
      streamIds = await this.catchUpStreams(socket, work, vaultId);
    });
    for (const id of streamIds) scope.changedIds.add(id);
    if (this.isActiveOpenScope(scope.epoch, scope.accountEpoch)) {
      await this.refreshSyncedWorkspace(scope, scope.changedIds);
    }
  }

  private async refreshSyncedWorkspace(
    scope: { epoch: number; accountEpoch: number },
    changedIds: Set<string>,
  ) {
    if (!isWorkspaceReadOnly(useVault.getState())) {
      for (const id of await this.mergeConflicts()) changedIds.add(id);
    }
    await this.runtime.writes.catch(() => {});
    if (!this.isActiveOpenScope(scope.epoch, scope.accountEpoch)) return;
    await this.actions().refresh({ ids: changedIds });
  }

  private throwIfLockedMidSync(error: unknown, lockEpoch: number, accountEpoch: number) {
    if (
      !(error instanceof ApiError && error.status === 401) &&
      ((lockEpoch !== this.runtime.lockGeneration && !useVault.getState().pendingKeys) ||
        accountEpoch !== this.runtime.accountGeneration)
    ) {
      throw new Error("保管庫はロックされています", { cause: error });
    }
  }

  private async runIteration(lockEpoch: number, session: Session | null, accountEpoch: number) {
    let work = this.requested;
    this.requested = {};
    try {
      try {
        return await this.syncIteration(work, lockEpoch, session, accountEpoch);
      } catch (error) {
        if (!shouldRefreshWorkspaceMetadata(error) || (work.keys && work.workspaces)) throw error;
        work = { ...work, ...fullSync, workspaceList: undefined };
        return await this.syncIteration(work, lockEpoch, session, accountEpoch);
      }
    } catch (error) {
      this.throwIfLockedMidSync(error, lockEpoch, accountEpoch);
      const failure = await this.status.checkSessionFailure(error, session, accountEpoch, work);
      if (this.status.shouldRequeueOnError(failure, lockEpoch, session, accountEpoch)) {
        this.request(work);
      }
      throw failure;
    }
  }

  runSync = async () => {
    const session = useVault.getState().session;
    const lockEpoch = this.runtime.lockGeneration;
    const accountEpoch = this.runtime.accountGeneration;
    set({ syncStatus: "同期しています…" });
    try {
      do {
        if (!(await this.runIteration(lockEpoch, session, accountEpoch))) return;
      } while (this.shouldSyncAgain());
      await this.status.publishSyncResult(lockEpoch, session, accountEpoch, this.hasPendingSync);
    } catch (e) {
      await this.status.handleRunSyncError(e, session, lockEpoch, accountEpoch);
      throw e;
    }
  };
}
