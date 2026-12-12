import * as v from "valibot";
import { deviceScopeChanged } from "@/application/account/session-changes.client";
import { type SyncWork } from "@/application/sync/sync-work.client";
import { navigationCursor, pageVersion } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { isDeviceRevokedError } from "@/application/vault-core.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api, ApiError, isApiErrorCode } from "@veylo/api-client";
import {
  type Session,
  type SyncStatus,
  idSchema,
  syncFingerprint,
  workspaceFingerprint,
  type StreamUpdate,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

const set = useVault.setState;

export function selectedPageId(selected: string | null): string | null {
  return selected && v.safeParse(idSchema, selected).success ? selected : null;
}
function pageStatusChanged(status: SyncStatus, selected: string | null, version: number) {
  return (status.page?.id ?? null) !== selected || (status.page?.version ?? 0) !== version;
}
async function reportedWorkspaces(status: SyncStatus, pendingName: unknown) {
  if (!status.workspaceList || pendingName) return;
  if ((await workspaceFingerprint(status.workspaceList)) !== status.workspaces) {
    throw new Error("ワークスペースの同期応答が一致しません");
  }
  return status.workspaceList;
}

export class VaultSyncStatus {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private syncInBackground: (options?: { ifIdle?: boolean; work?: SyncWork }) => void,
  ) {}

  async syncCursor(workspaceId?: string) {
    const store = this.runtime.requireStore();
    return Number(
      (await store.meta.get(workspaceId ? `cursor:${workspaceId}` : "cursor"))?.value ?? 0,
    );
  }

  syncHint = async (cursor: number, workspaceId?: string) => {
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    if (cursor <= (await this.syncCursor(workspaceId))) return;
    if (this.actions().isOpenGeneration(epoch) && accountEpoch === this.runtime.accountGeneration) {
      this.syncInBackground({ work: { cursor } });
    }
  };

  private async localMetadata(store: LocalStore) {
    const [keyVersion, bundle, list] = await Promise.all([
      store.meta.get("keyVersion"),
      store.bundle(),
      this.actions().cachedWorkspaces(store),
    ]);
    const writableVaultIds = [
      ...(bundle?.vaults.filter((vault) => vault.kind === "notes").map(({ id }) => id) ?? []),
      ...list.filter((w) => w.access && !w.revoked && w.role !== "viewer").map(({ id }) => id),
    ];
    const [keys, workspaces, pending] = await Promise.all([
      syncFingerprint([Number(keyVersion?.value ?? 0), bundle]),
      workspaceFingerprint(list),
      store.hasPendingForVaults(writableVaultIds),
    ]);
    return { keys, workspaces, pending, bundle };
  }

  syncStatus = async (status: SyncStatus, vaultId: string, workspaceId?: string) => {
    if (!status.selective) return this.syncLegacyStatus(status, workspaceId);
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const selected = selectedPageId(useVault.getState().selected);
    const [cursor, metadata, pendingName, version] = await Promise.all([
      navigationCursor(store, vaultId),
      this.localMetadata(store),
      store.meta.get("workspaceNamePending"),
      selected ? pageVersion(store, vaultId, selected) : 0,
    ]);
    if (
      !this.actions().isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    const workspaces = metadata.workspaces !== status.workspaces || !!pendingName;
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces,
      pull: status.cursor !== cursor,
      page: pageStatusChanged(status, selected, version),
    };
    if (metadata.pending || Object.values(work).some(Boolean)) {
      const workspaceList = await reportedWorkspaces(status, pendingName);
      if (
        this.actions().isOpenGeneration(epoch) &&
        accountEpoch === this.runtime.accountGeneration
      ) {
        this.syncInBackground({ work: { ...work, workspaceList } });
      }
    }
  };

  private async syncLegacyStatus(status: SyncStatus, workspaceId?: string) {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const [cursor, metadata, pendingName] = await Promise.all([
      this.syncCursor(workspaceId),
      this.localMetadata(store),
      store.meta.get("workspaceNamePending"),
    ]);
    const ids = workspaceId ? [workspaceId] : (metadata.bundle?.vaults ?? []).map(({ id }) => id);
    const heads = await store.meta.bulkGet(ids.map((id) => `sync-head:${id}`));
    if (
      !this.actions().isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    const head = Math.max(cursor, ...heads.map((row) => Number(row?.value ?? 0)));
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces: metadata.workspaces !== status.workspaces || !!pendingName,
      pull: status.cursor < head,
      cursor: status.cursor > cursor ? status.cursor : undefined,
    };
    if (metadata.pending || Object.values(work).some(Boolean)) this.syncInBackground({ work });
  }

  syncSelection = () => this.syncInBackground({ work: { page: true } });

  syncUpdate = (update: StreamUpdate, vaultId: string) =>
    this.syncInBackground({ work: { updates: [{ vaultId, update }] } });

  isSameApprovedSession(session: Session | null, accountEpoch?: number) {
    const current = useVault.getState().session;
    return Boolean(
      session &&
      current?.approved &&
      current.userId === session.userId &&
      current.deviceId === session.deviceId &&
      (accountEpoch === undefined || accountEpoch === this.runtime.accountGeneration),
    );
  }

  isVaultOpenForSync() {
    const { phase, approvalRequest } = useVault.getState();
    return phase === "open" && !approvalRequest;
  }

  assertOpenSyncScope(lockEpoch: number, epoch?: number) {
    if (
      lockEpoch !== this.runtime.lockGeneration ||
      !this.isVaultOpenForSync() ||
      (epoch !== undefined && epoch !== this.runtime.generation)
    ) {
      throw new Error("保管庫はロックされています");
    }
  }

  private canPublishSync(lockEpoch: number, session: Session | null, accountEpoch: number) {
    return (
      this.isSameApprovedSession(session, accountEpoch) &&
      lockEpoch === this.runtime.lockGeneration &&
      useVault.getState().phase === "open"
    );
  }

  async publishSyncResult(lockEpoch: number, session: Session | null, accountEpoch: number) {
    const store = this.runtime.store;
    if (!store || !this.canPublishSync(lockEpoch, session, accountEpoch)) return;
    const [unverified, pending, conflicts] = await Promise.all([
      store.meta.where("key").startsWithAnyOf("unverified:", "unverified-navigation:").count(),
      this.actions().pendingCount(),
      this.actions().conflictCount(),
    ]);
    if (!this.canPublishSync(lockEpoch, session, accountEpoch)) return;
    set({
      syncStatus: unverified ? "未認証の更新があります。所有者に確認してください" : "同期済み",
      pending,
      conflicts,
    });
  }

  // Logout can hold the session lock while draining sync. Probe without taking that lock.
  async verifySession(work: SyncWork, session: Session | null) {
    const current = await api.v1.me().catch((cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 401) throw cause;
      throw new TypeError("Session verification unavailable", { cause });
    });
    if (!session || !current.approved || deviceScopeChanged(session, current)) {
      throw new ApiError(401, { error: "SESSION_CHANGED" });
    }
    work.verifySession = false;
  }

  async checkSessionFailure(
    error: unknown,
    session: Session | null,
    accountEpoch: number,
    work: SyncWork,
  ) {
    if (
      work.verifySession ||
      !isApiErrorCode(error, "SESSION_EXPIRED", 401) ||
      !this.isSameApprovedSession(session, accountEpoch)
    ) {
      return error;
    }
    // Keep the check on the requeued work until the cookie's scope is known.
    work.verifySession = true;
    try {
      await this.verifySession(work, session);
      return new TypeError("Session changed during sync", { cause: error });
    } catch (cause) {
      return cause;
    }
  }

  async handleRunSyncError(
    e: unknown,
    session: Session | null,
    lockEpoch: number,
    accountEpoch: number,
  ) {
    if (isDeviceRevokedError(e)) {
      if (this.isSameApprovedSession(session, accountEpoch)) {
        await this.actions().lockRevokedDevice(true);
      }
    } else if (e instanceof ApiError && e.status === 401) {
      if (this.isSameApprovedSession(session, accountEpoch)) this.actions().clearCloudSession();
    } else if (
      this.isSameApprovedSession(session, accountEpoch) &&
      lockEpoch === this.runtime.lockGeneration
    ) {
      set({ syncStatus: "同期を再試行します" });
    }
  }
}
