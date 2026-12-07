import * as v from "valibot";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import { decryptItem, itemKey, encryptAttachment, decryptAttachment } from "@veylo/crypto";
import {
  type EncryptedItem,
  type Workspace,
  type Attachment,
  requireValue,
  attachmentSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { synchronize } from "@veylo/sync";

export class VaultSyncTransport {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}

  syncForBackup = async () => {
    if (!navigator.onLine || !this.runtime.socket) return;
    await this.runtime.syncDone?.catch(() => {});
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    this.actions().assertOpenGeneration(epoch);
    const workspaces = await this.actions().cachedWorkspaces(store);
    for (const { id, access, revoked } of workspaces) {
      if (revoked) continue;
      this.actions().assertOpenGeneration(epoch);
      if (accountEpoch !== this.runtime.accountGeneration) {
        throw new Error("保管庫はロックされています");
      }
      await synchronize(
        store,
        { pull: this.pullVault(access ? id : undefined) },
        id,
        this.validateSyncItem,
      );
    }
  };

  upgradeQueuedItems = async (
    vaultId: string,
    version: number,
    store: LocalStore = this.runtime.requireStore(),
  ): Promise<Set<string>> => {
    const accountEpoch = this.runtime.accountGeneration;
    const upgradedIds = new Set<string>();
    const upgrade = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        const epoch = this.runtime.generation;
        for (const queued of await store.queueByVault(vaultId)) {
          if (queued.item.keyVersion === version) continue;
          if (queued.item.keyVersion > version) {
            throw new Error("鍵バージョンの巻き戻しを検出しました");
          }
          await this.actions().validateIncomingItem(queued.item);
          const value = await decryptItem(itemKey(this.runtime.keys, queued.item), queued.item);
          const item = await encryptPage(
            requireValue(this.runtime.keys.get(vaultId)),
            { vaultId, keyVersion: version, id: queued.item.id, deleted: queued.item.deleted },
            value,
          );
          this.actions().assertOpenGeneration(epoch);
          if (accountEpoch !== this.runtime.accountGeneration) {
            throw new Error("保管庫はロックされています");
          }
          await store.save(item, queued.item.revisionId);
          upgradedIds.add(queued.item.id);
        }
        return;
      });
    this.runtime.writes = upgrade.catch(() => {});
    await upgrade;
    return upgradedIds;
  };

  uploadPendingAttachment = async (
    row: { id: string; asset: Attachment; uploaded: number },
    vaultId: string,
    version: number,
    store: LocalStore = this.runtime.requireStore(),
  ) => {
    const accountEpoch = this.runtime.accountGeneration;
    let asset = row.asset;
    if (asset.keyVersion !== version) {
      // A lost upload response may leave an immutable historical file on the server.
      try {
        const existing = await api.v1.files.get(row.id);
        if (JSON.stringify(existing) !== JSON.stringify(v.parse(attachmentSchema, asset))) {
          throw new Error("添付データの差し替えを検出しました");
        }
        if (accountEpoch !== this.runtime.accountGeneration) {
          throw new Error("保管庫はロックされています");
        }
        await store.attachments.update(row.id, { uploaded: 1 });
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
      if (accountEpoch !== this.runtime.accountGeneration) {
        throw new Error("保管庫はロックされています");
      }
      await store.attachments.put({ ...row, asset });
    }
    await api.v1.files.put(row.id, asset);
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
    await store.attachments.update(row.id, { uploaded: 1 });
  };

  syncVault = async (
    vaultId: string,
    currentVaultId: string,
    workspaces: Workspace[],
    pull: boolean,
  ): Promise<Set<string>> => {
    const store = this.runtime.requireStore();
    const shared = workspaces.find((w) => w.id === vaultId && w.access && !w.revoked);
    if (vaultId !== requireValue(this.actions().personalVault()).id && !shared) return new Set();
    const version = shared
      ? (shared.keyVersion ?? 1)
      : requireValue(this.actions().personalVault()).keyVersion;
    const writable = await this.canPublishWorkspaceDrafts(store, shared, version);
    const changedIds = writable
      ? await this.prepareWrites(store, vaultId, version)
      : new Set<string>();
    const synced = await synchronize(
      store,
      this.workspaceTransport(shared?.id, pull, writable, vaultId === currentVaultId),
      vaultId,
      this.validateSyncItem,
    );
    for (const id of synced.changedIds) changedIds.add(id);
    return changedIds;
  };

  private async canPublishWorkspaceDrafts(
    store: LocalStore,
    workspace: Workspace | undefined,
    version: number,
  ) {
    if (!workspace) return true;
    if (workspace.role === "viewer" || workspace.rotationPending) return false;
    if (version === 1 || workspace.ownerId === useVault.getState().bundle?.id) return true;
    return !(await this.hasDraftsFromPreviousMembership(store, workspace.id, version));
  }

  private async hasDraftsFromPreviousMembership(
    store: LocalStore,
    vaultId: string,
    version: number,
  ) {
    // Only the owner retains membership across a stop-sharing generation change.
    const [queue, attachments] = await Promise.all([
      store.queueByVault(vaultId),
      store.attachments.where("[asset.vaultId+uploaded]").equals([vaultId, 0]).toArray(),
    ]);
    return (
      queue.some(({ item }) => item.keyVersion < version) ||
      attachments.some(({ asset }) => asset.keyVersion < version)
    );
  }

  private async prepareWrites(store: LocalStore, vaultId: string, version: number) {
    const changedIds = await this.upgradeQueuedItems(vaultId, version, store);
    for (const row of await store.attachments
      .where("[asset.vaultId+uploaded]")
      .equals([vaultId, 0])
      .toArray()) {
      await this.uploadPendingAttachment(row, vaultId, version, store);
    }
    return changedIds;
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
    if (version !== undefined && item.keyVersion > version) {
      throw new ApiError(422, { error: "KEY_REFRESH_REQUIRED" });
    }
    return this.actions().validateIncomingItem(item, true);
  };
}
