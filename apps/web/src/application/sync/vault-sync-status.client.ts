import * as vb from "valibot";
import { type SyncWork } from "@/application/sync/sync-work.client";
import { navigationCursor, pageVersion } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import {
  type SyncStatus,
  idSchema,
  syncFingerprint,
  workspaceFingerprint,
  type StreamUpdate,
} from "@veylo/shared";

export function selectedPageId(selected: string | null): string | null {
  return selected && vb.safeParse(idSchema, selected).success ? selected : null;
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

export class VaultSyncStatus {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
    private syncInBackground: (options?: { ifIdle?: boolean; work?: SyncWork }) => void,
  ) {}

  async syncCursor(workspaceId?: string) {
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
}
