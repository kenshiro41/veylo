import {
  migratePersonalFiles,
  recoverRegisteredAttachment,
  putPendingAttachment,
} from "@/application/attachments/registered-attachment.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { resumePqNotes } from "@/application/sync/pq-notes.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultScope } from "@/application/vault-scope.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import {
  canPublishWorkspaceItem,
  holdWorkspaceAttachment,
  pendingWorkspaceAttachments,
  workspaceAllowsWrites,
  workspaceDraftFloor,
  workspaceDraftScope,
} from "@/application/workspaces/workspace-drafts.client";
import { preservePendingWorkspaces } from "@/application/workspaces/workspace-list.client";
import { api, ApiError } from "@veylo/api-client";
import { decryptItem, itemKey, encryptAttachment, decryptAttachment } from "@veylo/crypto";
import {
  type EncryptedItem,
  type Workspace,
  type Attachment,
  PQ_REVIEW,
  requireValue,
} from "@veylo/shared";
import { type LocalStore, pendingDraftKeyVersion } from "@veylo/storage";
import { synchronize } from "@veylo/sync";

type Dependencies = {
  reading: Pick<VaultReading, "refresh" | "validateIncomingItem">;
  scope: Pick<VaultScope, "notesVault" | "personalVault">;
  transition: Pick<VaultTransitions, "assertOpenGeneration">;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces">;
};

type PendingAttachment = { id: string; asset: Attachment; uploaded: number };
type AttachmentTarget = {
  vaultId: string;
  version: number;
  floor?: number;
  store: LocalStore;
  scope?: string;
};

export class VaultSyncTransport {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
  ) {}

  syncForBackup = async () => {
    if (!navigator.onLine || !this.runtime.socket) return;
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const assertCurrent = () => {
      this.actions.transition.assertOpenGeneration(epoch);
      if (accountEpoch !== this.runtime.accountGeneration) {
        throw new Error("保管庫はロックされています");
      }
    };
    await this.runtime.syncDone?.catch(() => {});
    assertCurrent();
    const store = this.runtime.requireStore();
    const currentVaultId = requireValue(this.actions.scope.notesVault()).id;
    const cached = await this.actions.workspaces.cachedWorkspaces(store);
    assertCurrent();
    const workspaces = preservePendingWorkspaces(cached, useVault.getState().workspaces);
    for (const { id, access, revoked, keyPending } of workspaces) {
      if (revoked || keyPending) continue;
      const { changedIds } = await synchronize(
        store,
        { pull: this.pullVault(access ? id : undefined) },
        id,
        this.validateSyncItem,
      );
      assertCurrent();
      if (id === currentVaultId && changedIds.length) {
        await this.runtime.writes.catch(() => {});
        assertCurrent();
        await this.actions.reading.refresh({ ids: changedIds });
        assertCurrent();
      }
    }
  };

  upgradeQueuedItems = async (
    vaultId: string,
    version: number,
    store: LocalStore = this.runtime.requireStore(),
    floor = 1,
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
          if (floor > 1 && (await pendingDraftKeyVersion(store.revisions, queued.item)) < floor) {
            continue;
          }
          await this.actions.reading.validateIncomingItem(queued.item);
          const value = await decryptItem(itemKey(this.runtime.keys, queued.item), queued.item);
          const item = await encryptPage(
            requireValue(this.runtime.keys.get(vaultId)),
            { vaultId, keyVersion: version, id: queued.item.id, deleted: queued.item.deleted },
            value,
          );
          this.actions.transition.assertOpenGeneration(epoch);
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

  private async updatePendingAttachment(
    store: LocalStore,
    row: PendingAttachment,
    update: { asset: Attachment; uploaded: 0 | 1 },
    accountEpoch: number,
  ) {
    this.assertAttachmentAccount(accountEpoch);
    await store.transaction("rw", store.attachments, async () => {
      const current = await store.attachments.get(row.id);
      this.assertAttachmentAccount(accountEpoch);
      if (
        current?.uploaded !== row.uploaded ||
        JSON.stringify(current.asset) !== JSON.stringify(row.asset)
      ) {
        throw new Error("添付が更新されました。同期をやり直してください");
      }
      await store.attachments.update(row.id, update);
    });
  }

  private assertAttachmentAccount(accountEpoch: number) {
    if (accountEpoch !== this.runtime.accountGeneration) {
      throw new Error("保管庫はロックされています");
    }
  }

  private async reencryptAttachment(
    row: PendingAttachment,
    target: AttachmentTarget,
    accountEpoch: number,
  ) {
    const { vaultId, version, store } = target;
    const epoch = this.runtime.generation;
    const bytes = await decryptAttachment(this.runtime.keys, row.asset);
    let asset: Attachment;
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
    this.actions.transition.assertOpenGeneration(epoch);
    await this.updatePendingAttachment(store, row, { asset, uploaded: 0 }, accountEpoch);
    return asset;
  }

  uploadPendingAttachment = async (row: PendingAttachment, target: AttachmentTarget) => {
    const { store, version, floor = version, scope } = target;
    const accountEpoch = this.runtime.accountGeneration;
    let asset = row.asset;
    if (asset.keyVersion !== version) {
      const existing = await recoverRegisteredAttachment(this.runtime.keys, row, version);
      this.assertAttachmentAccount(accountEpoch);
      if (existing) {
        return this.updatePendingAttachment(
          store,
          row,
          { asset: existing, uploaded: 1 },
          accountEpoch,
        );
      }
      if (scope !== undefined && asset.keyVersion < floor) {
        await holdWorkspaceAttachment(store, row, scope);
        return;
      }
      asset = await this.reencryptAttachment(row, target, accountEpoch);
    }
    const registered = await putPendingAttachment(this.runtime.keys, asset);
    await this.updatePendingAttachment(
      store,
      { ...row, asset },
      { asset: registered, uploaded: 1 },
      accountEpoch,
    );
  };

  private resolveSyncTarget(vaultId: string, workspaces: Workspace[]) {
    const shared = workspaces.find((w) => w.id === vaultId && w.access && !w.revoked);
    const personal = requireValue(this.actions.scope.personalVault());
    if ((vaultId !== personal.id && !shared) || shared?.keyPending) return null;
    return {
      shared,
      version: shared ? (shared.keyVersion ?? 1) : personal.keyVersion,
    };
  }

  syncVault = async (
    vaultId: string,
    {
      store,
      currentVaultId,
      workspaces,
      pull,
    }: { store: LocalStore; currentVaultId: string; workspaces: Workspace[]; pull: boolean },
    assertCurrent: () => void,
  ): Promise<Set<string>> => {
    const target = this.resolveSyncTarget(vaultId, workspaces);
    if (!target) return new Set();
    const { shared, version } = target;
    const writable = workspaceAllowsWrites(shared);
    const accountId = useVault.getState().bundle?.id;
    const floor = workspaceDraftFloor(shared, accountId);
    const scope = workspaceDraftScope(shared, accountId);
    const changedIds = new Set<string>();
    let prepared = false;
    const sync = async (includeBodies: boolean) => {
      if (!prepared && writable) {
        const preparedIds = await this.prepareWrites({ store, vaultId, version, floor, scope });
        for (const id of preparedIds) changedIds.add(id);
        prepared = true;
      }
      assertCurrent();
      const synced = await synchronize(
        store,
        {
          ...this.workspaceTransport(
            shared?.id,
            includeBodies,
            writable,
            vaultId === currentVaultId,
          ),
          canPush:
            scope !== undefined
              ? (item) =>
                  canPublishWorkspaceItem(store, item, this.runtime.keys, { version, floor })
              : undefined,
        },
        vaultId,
        this.validateSyncItem,
      );
      for (const id of synced.changedIds) changedIds.add(id);
    };
    if (PQ_REVIEW && !shared) {
      const migrating = await resumePqNotes(
        {
          history: api.v1.sync,
          migrateFiles: () =>
            migratePersonalFiles(store, this.runtime.keys, { vaultId, version, assertCurrent }),
          store,
          vaultId,
          version,
          runtime: this.runtime,
          validate: (item) => this.actions.reading.validateIncomingItem(item),
          assertCurrent,
        },
        () => sync(true),
      );
      if (migrating) return changedIds;
    }
    await sync(pull);
    return changedIds;
  };

  private async prepareWrites(target: AttachmentTarget) {
    const { store, vaultId, version, floor = 1, scope } = target;
    const changedIds = await this.upgradeQueuedItems(vaultId, version, store, floor);
    for (const row of await pendingWorkspaceAttachments(store, vaultId, scope)) {
      await this.uploadPendingAttachment(row, target);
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
    return this.actions.reading.validateIncomingItem(item, true);
  };
}
