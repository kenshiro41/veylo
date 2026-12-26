import * as v from "valibot";
import { type NotionImport } from "@/application/notion-import/notion-import.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type Item, assertParent, itemSchema } from "@veylo/core";
import { encryptAttachment } from "@veylo/crypto";
import { type Attachment, type EncryptedItem } from "@veylo/shared";
import { type LocalStore, withHistoryOrder } from "@veylo/storage";
export async function persistNotionImport(
  db: LocalStore,
  data: NotionImport,
  {
    vault,
    key,
    getItems,
    assertOpen,
  }: {
    vault: { id: string; keyVersion: number };
    key: CryptoKey;
    getItems: () => Item[];
    assertOpen: () => void;
  },
) {
  assertOpen();
  const crdt = await import("@/application/pages/page-crdt.client");
  assertOpen();
  const links = new Map<string, string>();
  const attachments: { id: string; asset: Attachment; uploaded: number }[] = [];
  for (const file of data.attachments) {
    assertOpen();
    const asset = await encryptAttachment(key, vault.id, vault.keyVersion, file.bytes);
    links.set(`veylo-file:${file.reference}`, `veylo-file:${asset.id}`);
    links.set(`#file=${file.reference}`, `#file=${asset.id}`);
    attachments.push({ id: asset.id, asset, uploaded: 0 });
  }
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([field, child]) => [
        field,
        (field === "url" || field === "href") && typeof child === "string"
          ? (links.get(child) ?? child)
          : rewrite(child),
      ]),
    );
  };
  const pages = data.pages.map((page) => v.parse(itemSchema, rewrite(page)));
  const items = getItems();
  appendToHierarchy(items, pages);
  const allPages = [...items, ...pages];
  const encrypted: EncryptedItem[] = [];
  for (const page of pages) {
    assertOpen();
    assertParent(page, allPages);
    const document = crdt.loadPage(page, page.id);
    try {
      encrypted.push(
        await encryptPage(
          key,
          { id: page.id, vaultId: vault.id, keyVersion: vault.keyVersion, deleted: false },
          crdt.snapshotPage(document),
        ),
      );
    } finally {
      document.doc.destroy();
    }
  }
  assertOpen(); // 暗号化・検証を終えてから一括保存し、失敗時の半端な取り込みを防ぐ。
  await db.transaction("rw", [db.items, db.queue, db.revisions, db.attachments], async () => {
    assertOpen();
    await db.items.bulkAdd(
      encrypted.map((item) => ({ id: item.id, item, version: 0, localOrder: 0 })),
    );
    await db.queue.bulkAdd(
      encrypted.map((item) => ({ id: item.revisionId, baseVersion: 0, item })),
    );
    await db.revisions.bulkAdd(
      encrypted.map((item) => withHistoryOrder({ id: item.revisionId, itemId: item.id, item })),
    );
    await db.attachments.bulkAdd(attachments);
  });
  return { pages, encrypted };
}
function appendToHierarchy(items: Item[], pages: Item[]) {
  const nextOrder = new Map<string | null, number>();
  for (const page of items) {
    nextOrder.set(page.parentId, Math.max(nextOrder.get(page.parentId) ?? -1, page.order));
  }
  for (const page of pages) {
    page.order = (nextOrder.get(page.parentId) ?? -1) + 1;
    nextOrder.set(page.parentId, page.order);
  }
}
