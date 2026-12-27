import * as v from "valibot";
import {
  verifyCurrentSession,
  withSessionProbe,
} from "@/application/account/session-changes.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type SyncWork } from "@/application/sync/sync-work.client";
import { navigationCursor, pageVersion } from "@/application/sync/vault-stream.client";
import { isDeviceRevokedError } from "@/application/vault-error.client";
import { type VaultScope } from "@/application/vault-scope.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import {
  hasPublishableWorkspaceDrafts,
  workspaceAllowsWrites,
} from "@/application/workspaces/workspace-drafts.client";
import { preservePendingWorkspaces } from "@/application/workspaces/workspace-list.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
import {
  type Session,
  type SyncStatus,
  PQ_REVIEW,
  idSchema,
  syncFingerprint,
  workspaceFingerprint,
  type StreamUpdate,
  type Workspace,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  scope: Pick<VaultScope, "conflictCount" | "pendingCount">;
  session: Pick<VaultAccountSession, "clearCloudSession" | "lockRevokedDevice">;
  transition: Pick<VaultTransitions, "isOpenGeneration">;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces">;
};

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

function syncWorkspaceMetadata(workspace: Workspace) {
  if (!workspace.grantRequired) return workspace;
  const {
    access: _access,
    grantDeviceId: _grantDevice,
    keyPending: _pending,
    ...metadata
  } = workspace;
  return metadata;
}

export class VaultSyncStatus {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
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
    if (
      this.actions.transition.isOpenGeneration(epoch) &&
      accountEpoch === this.runtime.accountGeneration
    ) {
      this.syncInBackground({ work: { cursor } });
    }
  };

  private async localMetadata(store: LocalStore, remoteWorkspaces: string) {
    const [keyVersion, bundle, list] = await Promise.all([
      store.meta.get("keyVersion"),
      store.bundle(),
      this.actions.workspaces.cachedWorkspaces(store),
    ]);
    const personalVaultIds =
      bundle?.vaults.filter((vault) => vault.kind === "notes").map(({ id }) => id) ?? [];
    const workspaces = preservePendingWorkspaces(list, useVault.getState().workspaces);
    const shared = workspaces.filter(
      (workspace) => workspace.access && workspaceAllowsWrites(workspace),
    );
    const [keys, fingerprint, pending, sharedPending] = await Promise.all([
      syncFingerprint([Number(keyVersion?.value ?? 0), bundle]),
      workspaceFingerprint(list.map(syncWorkspaceMetadata)),
      store.hasPendingForVaults(personalVaultIds),
      Promise.all(
        shared.map((workspace) =>
          hasPublishableWorkspaceDrafts(store, workspace, bundle?.id, this.runtime.keys),
        ),
      ),
    ]);
    return {
      keys,
      refreshWorkspaces:
        fingerprint !== remoteWorkspaces ||
        workspaces.some((workspace) => !workspace.revoked && workspace.keyPending),
      pending: pending || sharedPending.some(Boolean),
      bundle,
    };
  }

  syncStatus = async (status: SyncStatus, vaultId: string, workspaceId?: string) => {
    if (!status.selective) return this.syncLegacyStatus(status, workspaceId);
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const selected = selectedPageId(useVault.getState().selected);
    const [cursor, metadata, pendingName, version] = await Promise.all([
      navigationCursor(store, vaultId),
      this.localMetadata(store, status.workspaces),
      store.meta.get("workspaceNamePending"),
      selected ? pageVersion(store, vaultId, selected) : 0,
    ]);
    if (
      !this.actions.transition.isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    const workspaces = metadata.refreshWorkspaces || !!pendingName;
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces,
      pull: status.cursor !== cursor,
      page: pageStatusChanged(status, selected, version),
    };
    if (metadata.pending || Object.values(work).some(Boolean)) {
      const workspaceList = await reportedWorkspaces(status, pendingName);
      if (
        this.actions.transition.isOpenGeneration(epoch) &&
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
      this.localMetadata(store, status.workspaces),
      store.meta.get("workspaceNamePending"),
    ]);
    const ids = workspaceId ? [workspaceId] : (metadata.bundle?.vaults ?? []).map(({ id }) => id);
    const heads = await store.meta.bulkGet(ids.map((id) => `sync-head:${id}`));
    if (
      !this.actions.transition.isOpenGeneration(epoch) ||
      accountEpoch !== this.runtime.accountGeneration
    ) {
      return;
    }
    const head = Math.max(cursor, ...heads.map((row) => Number(row?.value ?? 0)));
    const work = {
      keys: metadata.keys !== status.keys,
      workspaces: metadata.refreshWorkspaces || !!pendingName,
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

  shouldRequeueOnError(
    error: unknown,
    lockEpoch: number,
    session: Session | null,
    accountEpoch: number,
  ) {
    return (
      !(error instanceof ApiError && error.status === 401) &&
      this.canPublishSync(lockEpoch, session, accountEpoch)
    );
  }

  async publishSyncResult(
    lockEpoch: number,
    session: Session | null,
    accountEpoch: number,
    hasPendingWork: () => boolean,
  ) {
    const store = this.runtime.store;
    if (!store || !this.canPublishSync(lockEpoch, session, accountEpoch)) return;
    const [unverified, pending, conflicts, migrating] = await Promise.all([
      store.meta.where("key").startsWithAnyOf("unverified:", "unverified-navigation:").count(),
      this.actions.scope.pendingCount(),
      this.actions.scope.conflictCount(),
      PQ_REVIEW && store.meta.where("key").startsWith("pqNotes:").count(),
    ]);
    if (!this.canPublishSync(lockEpoch, session, accountEpoch)) return;
    const { unsaved, workspaces } = useVault.getState();
    const keyPending = workspaces.some((workspace) => !workspace.revoked && workspace.keyPending);
    const incomplete = !!migrating || pending > 0 || conflicts > 0 || unsaved > 0;
    const syncStatus = hasPendingWork()
      ? "同期しています…"
      : unverified
        ? "未認証の更新があります。所有者に確認してください"
        : keyPending
          ? "共有鍵の受領待ち"
          : incomplete
            ? "同期未完了"
            : "同期済み";
    set({ syncStatus, pending, conflicts });
  }

  async verifySession(work: SyncWork, session: Session | null) {
    await withSessionProbe("sync", () => verifyCurrentSession(session, true));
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
        await this.actions.session.lockRevokedDevice(true);
      }
    } else if (e instanceof ApiError && e.status === 401) {
      if (this.isSameApprovedSession(session, accountEpoch)) {
        this.actions.session.clearCloudSession();
      }
    } else if (
      this.isSameApprovedSession(session, accountEpoch) &&
      lockEpoch === this.runtime.lockGeneration
    ) {
      set({ syncStatus: "同期を再試行します" });
    }
  }
}
