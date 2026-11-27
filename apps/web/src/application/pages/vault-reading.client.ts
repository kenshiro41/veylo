import * as v from "valibot";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { navigationPrefix, openNavigation } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault, isWorkspaceReadOnly } from "@/application/vault-state.client";
import { itemSchema, pageHierarchy, pageMetadata, type Item } from "@veylo/core";
import { type Unlocked, decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem, requireValue, navigationEventSchema } from "@veylo/shared";
import { type LocalStore, type LocalItem } from "@veylo/storage";
const set = useVault.setState;
export class VaultReading {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  incomingCandidate = async (id: string) => {
    const store = this.runtime.requireStore();
    const current = this.runtime.pageDocuments.get(id);
    const row = !current && (await store.items.get(id));
    return current
      ? requireValue(this.runtime.crdt).clonePage(current)
      : row
        ? requireValue(this.runtime.crdt).loadPage(
            await decryptItem(itemKey(this.runtime.keys, row.item), row.item),
            row.item.revisionId,
            row.item.deleted,
          )
        : undefined;
  };
  assertPageIdentity = (page: PageDocument, id: string, deleted: boolean, message: string) => {
    if (page.id !== id || requireValue(this.runtime.crdt).pageDeleted(page) !== deleted)
      throw new Error(message);
  };
  validateCandidatePage = (
    value: unknown,
    item: EncryptedItem,
    candidate: PageDocument | undefined,
  ) => {
    if (v.parse(itemSchema, value).id !== item.id) throw new Error("CRDT のページIDが一致しません");
    const page = requireValue(this.runtime.crdt).loadPage(value, item.revisionId, item.deleted);
    try {
      this.assertPageIdentity(page, item.id, item.deleted, "CRDT の識別情報が一致しません");
      if (candidate) requireValue(this.runtime.crdt).mergePage(candidate, page);
    } finally {
      page.doc.destroy();
    }
  };
  private async decryptIncoming(item: EncryptedItem, epoch: number, isolate: boolean) {
    const key = itemKey(this.runtime.keys, item);
    try {
      const value = await decryptItem(key, item);
      return { authenticated: true, value } as const;
    } catch (error) {
      this.actions().assertOpenGeneration(epoch);
      if (!isolate) throw error;
      if (error instanceof DOMException && error.name === "OperationError") {
        this.actions().report(
          new Error(
            "認証できない更新を隔離しました。正常な内容と未送信の編集は保持しています。所有者に確認してください",
          ),
        );
        return { authenticated: false } as const;
      } // JSON errors occur after authenticated decryption and follow the invalid-page path below.
      if (!(error instanceof SyntaxError)) throw error;
      return { authenticated: true, value: undefined } as const;
    }
  }
  validateIncomingItem = async (item: EncryptedItem, isolate = false) => {
    const epoch = this.runtime.generation;
    const decrypted = await this.decryptIncoming(item, epoch, isolate);
    this.actions().assertOpenGeneration(epoch);
    if (!decrypted.authenticated) return "unauthenticated" as const;
    if (
      useVault.getState().bundle?.vaults.find((vault) => vault.id === item.vaultId)?.kind ===
      "passwords"
    )
      return;
    const candidate = await this.incomingCandidate(item.id);
    try {
      await this.validateNavigation(item, decrypted.value);
      this.actions().assertOpenGeneration(epoch);
      this.validateCandidatePage(decrypted.value, item, candidate);
    } catch (error) {
      if (!isolate || !this.actions().isOpenGeneration(epoch)) throw error;
      this.actions().report(
        new Error(
          "不正なページ更新を隔離しました。正常な内容は保持しています。ページ履歴から復元するか、所有者に確認してください",
        ),
      );
      return false;
    } finally {
      candidate?.doc.destroy();
    }
  };
  private async validateNavigation(item: EncryptedItem, value: unknown) {
    if (!item.navigation) return;
    const metadata = await openNavigation(this.runtime.keys, {
      ...item,
      navigation: item.navigation,
    });
    if (JSON.stringify(metadata) !== JSON.stringify(v.parse(pageMetadata, value)))
      throw new Error("ページ一覧と本文が一致しません");
  }
  assertKnownVault = (item: EncryptedItem, currentKeys: Unlocked) => {
    const vault = useVault.getState().bundle?.vaults.find((entry) => entry.id === item.vaultId);
    const shared = useVault.getState().workspaces.some((w) => w.id === item.vaultId && w.access);
    if (!vault && !shared && !currentKeys.has(item.vaultId))
      throw new Error("不正な保管庫のアイテムを検出しました");
  };
  refreshPage = async (row: LocalItem, epoch: number, currentKeys: Unlocked) => {
    this.assertKnownVault(row.item, currentKeys);
    if (row.item.vaultId !== this.actions().notesVault()?.id) return;
    if (this.runtime.pageDocuments.get(row.id)?.storedRevision === row.item.revisionId) return;
    const key = itemKey(currentKeys, row.item);
    const value = await decryptItem(key, row.item);
    const incoming = requireValue(this.runtime.crdt).loadPage(
      value,
      row.item.revisionId,
      row.item.deleted,
    );
    try {
      this.assertPageIdentity(incoming, row.id, row.item.deleted, "CRDT の識別情報が一致しません");
    } catch (error) {
      incoming.doc.destroy();
      throw error;
    }
    if (epoch !== this.runtime.generation) {
      incoming.doc.destroy();
      return;
    }
    const page = this.mergeStoredPage(incoming);
    page.storedRevision = row.item.revisionId;
  };
  private mergeStoredPage(incoming: PageDocument) {
    const current = this.runtime.pageDocuments.get(incoming.id);
    if (current && requireValue(this.runtime.crdt).mergePage(current, incoming)) {
      incoming.doc.destroy();
      return current;
    }
    current?.doc.destroy();
    this.runtime.pageDocuments.set(incoming.id, incoming);
    return incoming;
  }
  private isStaleRead(epoch: number, accountEpoch: number) {
    return epoch !== this.runtime.generation || accountEpoch !== this.runtime.accountGeneration;
  }

  private async awaitPendingCounts() {
    let currentWrites: Promise<void>;
    let pending: number;
    let conflicts: number; // Include edits queued while stored snapshots were being decrypted.
    do {
      currentWrites = this.runtime.writes;
      await currentWrites.catch(() => {});
      pending = await this.actions().pendingCount();
      conflicts = await this.actions().conflictCount();
    } while (currentWrites !== this.runtime.writes);
    return { pending, conflicts };
  }

  refresh = async () => {
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const rows = await this.visibleRows(store);
    for (const row of rows) {
      if (this.isStaleRead(epoch, accountEpoch)) return;
      await this.refreshPage(row, epoch, currentKeys);
    }
    const { pending, conflicts } = await this.awaitPendingCounts();
    if (this.isStaleRead(epoch, accountEpoch)) return;
    const ids = new Set([...rows.map((row) => row.id), ...this.runtime.pageDocuments.keys()]);
    const items = [...ids].flatMap((id) => {
      const page = this.runtime.pageDocuments.get(id);
      return page && !requireValue(this.runtime.crdt).pageDeleted(page)
        ? [requireValue(this.runtime.crdt).readPage(page)]
        : [];
    });
    const displayed = await this.projectNavigation(store, items, rows, currentKeys);
    if (this.isStaleRead(epoch, accountEpoch)) return;
    const selected = useVault.getState().selected;
    set({
      items: pageHierarchy(displayed.items),
      uncachedPages: displayed.uncachedPages,
      selected: selected ?? displayed.items.at(0)?.id ?? null,
      pending,
      conflicts,
    });
  };
  private async projectNavigation(
    store: LocalStore,
    items: Item[],
    rows: LocalItem[],
    keys: Unlocked,
  ) {
    const uncachedPages = new Set<string>();
    const vault = this.actions().notesVault();
    if (!vault) return { items, uncachedPages };
    const updates = await this.navigationAhead(store, vault.id, rows);
    const displayed = new Map(items.map((item) => [item.id, item]));
    for (const { page } of updates) {
      const metadata = await openNavigation(keys, page);
      if (page.deleted) {
        displayed.delete(page.id);
        continue;
      }
      const cached = displayed.get(page.id);
      if (!cached) uncachedPages.add(page.id);
      displayed.set(page.id, { ...metadata, blocks: cached?.blocks ?? [] });
    }
    return { items: [...displayed.values()], uncachedPages };
  }
  private async navigationAhead(store: LocalStore, vaultId: string, rows: LocalItem[]) {
    const updates = await store.meta.where("key").startsWith(navigationPrefix(vaultId)).toArray();
    if (!updates.length) return [];
    const versions = new Map(rows.map((row) => [row.id, row.version]));
    const pending = isWorkspaceReadOnly(useVault.getState())
      ? new Set<string>()
      : new Set((await store.queue.toArray()).map(({ item }) => item.id));
    return updates
      .map((row) => v.parse(navigationEventSchema, row.value))
      .filter(({ page, version }) => {
        if (page.vaultId !== vaultId) throw new Error("不正な保管庫のページ一覧です");
        return (
          !pending.has(page.id) &&
          !this.runtime.dirtyPages.has(page.id) &&
          (versions.get(page.id) ?? 0) < version
        );
      });
  }
  private async visibleRows(store: LocalStore): Promise<LocalItem[]> {
    const state = useVault.getState();
    const rows = await store.items.toArray();
    if (!isWorkspaceReadOnly(state)) return rows;
    const pending = new Set((await store.queue.toArray()).map(({ item }) => item.id));
    const visible = await Promise.all(
      rows.map(async (row) => {
        if (row.item.vaultId !== state.workspaceId || !pending.has(row.id)) return row;
        // Keep drafts in the outbox while presenting the latest confirmed snapshot to viewers.
        const revisions = await store.revisions
          .where("itemId")
          .equals(row.id)
          .filter(
            (revision) =>
              revision.version !== undefined && revision.item.vaultId === state.workspaceId,
          )
          .sortBy("version");
        const confirmed = revisions.at(-1);
        if (confirmed?.version !== undefined)
          return { id: row.id, item: confirmed.item, version: confirmed.version };
      }),
    );
    return visible.filter((row) => row !== undefined);
  }
}
