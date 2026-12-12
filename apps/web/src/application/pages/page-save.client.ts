import { type PageDocument } from "@/application/pages/page-crdt.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultRuntime } from "@/application/vault-state.client";
import { decryptItem, itemKey } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { type LocalItem, type LocalStore, StaleLocalRevisionError } from "@veylo/storage";

type PageWrite = {
  runtime: VaultRuntime;
  store: LocalStore;
  page: PageDocument;
  key: CryptoKey;
  vault: { id: string; keyVersion: number };
  assertScope: () => void;
};

async function mergePersistedPage(
  { runtime, page, vault, assertScope }: PageWrite,
  row: LocalItem,
) {
  if (row.item.vaultId !== vault.id) throw new Error("アイテムの保管庫が一致しません");
  const crdt = requireValue(runtime.crdt);
  const value = await decryptItem(itemKey(runtime.keys, row.item), row.item);
  assertScope();
  const remote = crdt.loadPage(value, row.item.revisionId, row.item.deleted);
  try {
    if (!crdt.mergePage(page, remote)) throw new Error("ページの変更履歴が一致しません");
  } finally {
    remote.doc.destroy();
  }
}

// A confirmed remote update may reach IndexedDB before the editor sees it.
// Merge after the local edit and bind the encrypted snapshot to its actual storage base.
export async function persistEditedPage(write: PageWrite) {
  const { runtime, store, page, key, vault, assertScope } = write;
  const crdt = requireValue(runtime.crdt);
  let merged = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await store.items.get(page.id);
    assertScope();
    if (row && row.item.revisionId !== page.storedRevision) {
      await mergePersistedPage(write, row);
      merged = true;
    }
    const snapshot = crdt.snapshotPage(page);
    const deleted = crdt.pageDeleted(page);
    const encrypted = await encryptPage(
      key,
      { vaultId: vault.id, keyVersion: vault.keyVersion, id: page.id, deleted },
      snapshot,
      row?.item,
    );
    assertScope();
    try {
      await store.save(encrypted, row?.item.revisionId ?? null);
      const { crdt: _crdt, ...item } = snapshot;
      return { encrypted, item, deleted, merged };
    } catch (error) {
      if (!(error instanceof StaleLocalRevisionError)) throw error;
    }
  }
  throw new StaleLocalRevisionError();
}
