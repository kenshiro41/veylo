import { type VaultRuntime, db, useVault, isWorkspaceReadOnly } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { type PageDocument } from "./page-crdt.client";
import { type LocalItem } from "@veylo/storage";
import { type Unlocked, decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem, requireValue } from "@veylo/shared";
import { itemSchema, pageHierarchy } from "@veylo/core";
const set = useVault.setState;
export class VaultReading {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  incomingCandidate = async (id: string) => {
    const current = this.runtime.pageDocuments.get(id);
    const row = !current && (await db.items.get(id));
    return current
      ? requireValue(this.runtime.crdt).loadPage(
          requireValue(this.runtime.crdt).snapshotPage(current),
          current.base,
        )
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
    if (itemSchema.parse(value).id !== item.id) throw new Error("CRDT のページIDが一致しません");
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
    if (useVault.getState().bundle?.vaults.find((v) => v.id === item.vaultId)?.kind === "passwords")
      return;
    const candidate = await this.incomingCandidate(item.id);
    try {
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
  assertKnownVault = (item: EncryptedItem, currentKeys: Unlocked) => {
    const vault = useVault.getState().bundle?.vaults.find((v) => v.id === item.vaultId);
    const shared = useVault.getState().workspaces.some((w) => w.id === item.vaultId && w.access);
    if (!vault && !shared && !currentKeys.has(item.vaultId))
      throw new Error("不正な保管庫のアイテムを検出しました");
  };
  refreshPage = async (row: LocalItem, epoch: number, currentKeys: Unlocked) => {
    this.assertKnownVault(row.item, currentKeys);
    if (row.item.vaultId !== this.actions().notesVault()?.id) return;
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
    const current = this.runtime.pageDocuments.get(row.id);
    if (current && requireValue(this.runtime.crdt).mergePage(current, incoming))
      incoming.doc.destroy();
    else {
      current?.doc.destroy();
      this.runtime.pageDocuments.set(row.id, incoming);
    }
    const page = requireValue(this.runtime.pageDocuments.get(row.id));
    const item = requireValue(this.runtime.crdt).readPage(page);
    if (item.id !== row.id) throw new Error("アイテムの識別情報が不正です");
  };
  refresh = async () => {
    const epoch = this.runtime.generation;
    const currentKeys = this.runtime.keys;
    const rows = await this.visibleRows();
    for (const row of rows) {
      if (epoch !== this.runtime.generation) return;
      await this.refreshPage(row, epoch, currentKeys);
    }
    let currentWrites: Promise<void>;
    let pending: number;
    let candidateConflicts: number; // Include edits queued while stored snapshots were being decrypted.
    do {
      currentWrites = this.runtime.writes;
      await currentWrites.catch(() => {});
      pending = await this.actions().pendingCount();
      candidateConflicts = await this.actions().conflictCount();
    } while (currentWrites !== this.runtime.writes);
    if (epoch !== this.runtime.generation) return;
    const ids = new Set([...rows.map((row) => row.id), ...this.runtime.pageDocuments.keys()]);
    const items = [...ids].flatMap((id) => {
      const page = this.runtime.pageDocuments.get(id);
      return page && !requireValue(this.runtime.crdt).pageDeleted(page)
        ? [requireValue(this.runtime.crdt).readPage(page)]
        : [];
    });
    const selected = useVault.getState().selected;
    set({
      items: pageHierarchy(items),
      selected: selected ?? items.at(0)?.id ?? null,
      pending,
      conflicts: candidateConflicts,
    });
  };
  private async visibleRows(): Promise<LocalItem[]> {
    const state = useVault.getState();
    const rows = await db.items.toArray();
    if (!isWorkspaceReadOnly(state)) return rows;
    const pending = new Set((await db.queue.toArray()).map(({ item }) => item.id));
    const visible = await Promise.all(
      rows.map(async (row) => {
        if (row.item.vaultId !== state.workspaceId || !pending.has(row.id)) return row;
        // Keep drafts in the outbox while presenting the latest confirmed snapshot to viewers.
        const revisions = await db.revisions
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
