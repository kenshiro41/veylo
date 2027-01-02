import * as v from "valibot";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultHistoryDependencies } from "@/application/vault-dependencies.client";
import { type VaultRuntime, assertWorkspaceWritable } from "@/application/vault-state.client";
import { itemSchema, type Item } from "@veylo/core";
import { decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem, requireValue } from "@veylo/shared";
import {
  assertConflictVersion,
  type LocalStore,
  type LocalItem,
  type Conflict,
  type HistoryCursor,
} from "@veylo/storage";

const DEFAULT_HISTORY_PAGE_SIZE = 30;

function assertPreviewMatches(
  expected: Pick<Conflict, "version" | "local" | "remote"> | undefined,
  conflict: Conflict,
  row: LocalItem,
) {
  if (!expected) return;
  if (
    expected.version !== conflict.version ||
    expected.local.revisionId !== row.item.revisionId ||
    expected.remote.revisionId !== conflict.remote.revisionId
  ) {
    throw new Error("競合が更新されました。内容を確認して再試行してください");
  }
}

interface HistoryEntry {
  id: string;
  date: number;
  item: Item;
}

export interface HistoryPage {
  items: HistoryEntry[];
  nextCursor: HistoryCursor | null;
  hasMore: boolean;
  reset: boolean;
}

interface HistoryOptions {
  limit?: number;
  cursor?: HistoryCursor;
}

export class VaultHistory {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultHistoryDependencies,
  ) {}
  history = async (itemId: string, options: HistoryOptions = {}): Promise<HistoryPage> => {
    const store = this.runtime.requireStore();
    const epoch = this.runtime.generation;
    const page = await store.revisionsPage(itemId, {
      limit: options.limit ?? DEFAULT_HISTORY_PAGE_SIZE,
      cursor: options.cursor,
    });
    // Short-circuit only on mid-flight lock/unlock; post-lock calls keep the existing itemKey() error contract.
    if (this.runtime.generation !== epoch) this.actions.transition.assertOpenGeneration(epoch);
    const items = await Promise.all(
      page.revisions.map(async (r) => ({
        id: r.id,
        date: r.item.updatedAt,
        item: v.parse(itemSchema, await decryptItem(itemKey(this.runtime.keys, r.item), r.item)),
      })),
    );
    this.actions.transition.assertOpenGeneration(epoch);
    return {
      items,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      reset: page.reset,
    };
  };
  conflicts = async () => {
    const store = this.runtime.requireStore();
    const epoch = this.runtime.generation;
    const vaultId = this.actions.scope.notesVault()?.id;
    const rows = vaultId ? await store.conflictsByVault(vaultId) : [];
    const result = await Promise.all(
      rows.map(async (c) => {
        // Resolution operates on the latest persisted local branch, not the older conflict snapshot.
        const row = await store.items.get(c.id);
        const local = requireValue(row).item;
        if (local.vaultId !== vaultId) throw new Error("競合の保管庫が一致しません");
        this.actions.transition.assertOpenGeneration(epoch);
        return {
          ...c,
          local,
          localItem: v.parse(
            itemSchema,
            await decryptItem(itemKey(this.runtime.keys, local), local),
          ),
          remoteItem: v.parse(
            itemSchema,
            await decryptItem(itemKey(this.runtime.keys, c.remote), c.remote),
          ),
        };
      }),
    );
    this.actions.transition.assertOpenGeneration(epoch);
    return result;
  };
  encryptConflictChoice = async (
    local: PageDocument,
    choice: "local" | "remote" | "both",
    vault: { id: string; keyVersion: number; kind: "notes" | "passwords" },
    key: CryptoKey,
  ) => {
    if (choice === "remote") return;
    let copy: PageDocument | undefined;
    try {
      if (choice === "both") {
        const item = requireValue(this.runtime.crdt).readPage(local);
        const suffix = "（競合コピー）";
        const value = {
          ...item,
          id: crypto.randomUUID(),
          title: `${item.title.slice(0, 300 - suffix.length)}${suffix}`,
          parentId: null,
        };
        copy = requireValue(this.runtime.crdt).loadPage(value, value.id);
      }
      const page = copy ?? local;
      return {
        copyId: copy?.id,
        encrypted: await encryptPage(
          key,
          {
            vaultId: vault.id,
            keyVersion: vault.keyVersion,
            id: page.id,
            deleted: requireValue(this.runtime.crdt).pageDeleted(page),
          },
          requireValue(this.runtime.crdt).snapshotPage(page),
        ),
      };
    } finally {
      copy?.doc.destroy();
    }
  };
  commitConflict = async (
    conflict: Conflict,
    row: LocalItem,
    encrypted: EncryptedItem | undefined,
    store: LocalStore = this.runtime.requireStore(),
  ) => {
    const id = conflict.id; // Authenticate and encrypt both choices before atomically replacing the outbox.
    await store.transaction(
      "rw",
      [store.items, store.queue, store.conflicts, store.revisions, store.meta],
      async () => {
        const current = await store.conflicts.get(id);
        const local = await assertConflictVersion(store, {
          item: conflict.remote,
          version: conflict.version,
        });
        if (
          current?.version !== conflict.version ||
          current.remote.revisionId !== conflict.remote.revisionId ||
          local?.item.revisionId !== row.item.revisionId ||
          this.runtime.dirtyPages.has(id)
        ) {
          throw new Error("競合が更新されました。内容を確認して再試行してください");
        }
        await store.queue.where("item.id").equals(id).delete();
        await store.items.put({
          id,
          item: conflict.remote,
          version: conflict.version,
          localOrder: row.localOrder,
        });
        await store.confirmRevision(conflict.remote, conflict.version);
        if (encrypted) await store.save(encrypted);
        await store.conflicts.delete(id);
      },
    );
  };
  resolveStoredConflict = async (
    row: LocalItem,
    conflict: Conflict,
    choice: "local" | "remote" | "both",
    {
      vault,
      key,
      epoch,
      store = this.runtime.requireStore(),
    }: {
      vault: { id: string; keyVersion: number; kind: "notes" | "passwords" };
      key: CryptoKey;
      epoch: number;
      store?: LocalStore;
    },
  ) => {
    const id = conflict.id;
    const localValue = await decryptItem(itemKey(this.runtime.keys, row.item), row.item);
    const remoteValue = await decryptItem(
      itemKey(this.runtime.keys, conflict.remote),
      conflict.remote,
    );
    const local = requireValue(this.runtime.crdt).loadPage(
      localValue,
      row.item.revisionId,
      row.item.deleted,
    );
    let remote: PageDocument | undefined;
    try {
      remote = requireValue(this.runtime.crdt).loadPage(
        remoteValue,
        conflict.remote.revisionId,
        conflict.remote.deleted,
      );
      this.actions.reading.assertPageIdentity(
        local,
        id,
        row.item.deleted,
        "CRDT の識別情報が一致しません",
      );
      this.actions.reading.assertPageIdentity(
        remote,
        id,
        conflict.remote.deleted,
        "CRDT の識別情報が一致しません",
      );
      const choiceResult = await this.encryptConflictChoice(local, choice, vault, key);
      this.actions.transition.assertOpenGeneration(epoch);
      await this.commitConflict(conflict, row, choiceResult?.encrypted, store); // Explicit selection discards the other branch, including its in-memory CRDT.
      if (!this.runtime.dirtyPages.has(id)) {
        this.runtime.pageDocuments.get(id)?.doc.destroy();
        this.runtime.pageDocuments.delete(id);
      }
      return choiceResult?.copyId;
    } finally {
      local.doc.destroy();
      remote?.doc.destroy();
    }
  };
  resolve = async (
    id: string,
    choice: "local" | "remote" | "both",
    expected?: Pick<Conflict, "version" | "local" | "remote">,
  ) => {
    assertWorkspaceWritable();
    window.dispatchEvent(new Event("veylo:flush"));
    const store = this.runtime.requireStore();
    const epoch = this.runtime.generation;
    const vault = this.actions.scope.notesVault();
    const key = vault && this.runtime.keys.get(vault.id);
    let copyId: string | undefined;
    const write = this.runtime.writes
      .catch(() => {})
      .then(async () => {
        const conflict = await store.conflicts.get(id);
        if (!conflict) return false;
        if (!vault || !key || !this.actions.transition.isOpenGeneration(epoch)) {
          throw new Error("保管庫はロックされています");
        }
        this.actions.documents.assertSaved();
        if (conflict.local.vaultId !== vault.id || conflict.remote.vaultId !== vault.id) {
          throw new Error("競合の保管庫が一致しません");
        }
        const row = await store.items.get(id);
        if (!row) throw new Error("ページが見つかりません");
        assertPreviewMatches(expected, conflict, row);
        copyId = await this.resolveStoredConflict(row, conflict, choice, {
          vault,
          key,
          epoch,
          store,
        });
        return true;
      });
    this.runtime.writes = write.then(
      () => {
        return;
      },
      () => {
        return;
      },
    );
    if (!(await write)) return;
    await this.actions.reading.refresh({ ids: copyId ? [id, copyId] : [id] });
    await this.actions.sync.syncNow();
  };
}
