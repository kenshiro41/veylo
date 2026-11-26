import * as vb from "valibot";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, db, useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import { decryptItem, itemKey, encryptAttachment, decryptAttachment } from "@veylo/crypto";
import {
  type EncryptedItem,
  type Workspace,
  type Attachment,
  requireValue,
  attachmentSchema,
} from "@veylo/shared";
import { synchronize } from "@veylo/sync";

export class VaultSyncTransport {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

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
        if (JSON.stringify(existing) !== JSON.stringify(vb.parse(attachmentSchema, asset)))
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

  validateSyncItem = (item: EncryptedItem) => {
    const { bundle, workspaces } = useVault.getState();
    const vault = bundle?.vaults.find((entry) => entry.id === item.vaultId);
    const workspace = workspaces.find((entry) => entry.id === item.vaultId);
    const version = vault?.keyVersion ?? (workspace && (workspace.keyVersion ?? 1));
    if (version !== undefined && item.keyVersion > version)
      throw new ApiError(422, { error: "KEY_REFRESH_REQUIRED" });
    return this.actions().validateIncomingItem(item, true);
  };
}
