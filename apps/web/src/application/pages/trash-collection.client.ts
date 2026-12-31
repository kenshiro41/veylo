import * as v from "valibot";
import { type VaultRuntime } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { itemSchema } from "@veylo/core";
import { decryptItem, itemKey } from "@veylo/crypto";
import { type EncryptedItem } from "@veylo/shared";
import { withSyncLock } from "@veylo/sync";

export async function collectTrash(runtime: VaultRuntime, vaultId: string, check: () => void) {
  const store = runtime.requireStore();
  const references = new Map<string, Set<string>>();
  const retired = new Set<string>();
  const versions = new Map<string, number>();
  async function inspect(item: EncryptedItem) {
    check();
    const page = v.parse(itemSchema, await decryptItem(itemKey(runtime.keys, item), item));
    if (page.id !== item.id) throw new Error("ページの識別情報が一致しません");
    const ids = references.get(item.id) ?? new Set<string>();
    for (const match of JSON.stringify(page.blocks).matchAll(
      /(?:veylo-file:|#file=)([a-f0-9-]{36})/giu,
    )) {
      ids.add(match[1]);
    }
    references.set(item.id, ids);
  }
  async function observe(item: EncryptedItem, version: number) {
    if (version !== (versions.get(item.id) ?? 0) + 1 || retired.has(item.id)) {
      throw new Error("ページ履歴が連続していません");
    }
    versions.set(item.id, version);
    await inspect(item);
    if (item.navigation?.purged && item.deleted) retired.add(item.id);
  }
  async function snapshot() {
    let cursor = 0;
    for (;;) {
      check();
      const result = await api.v1.sync.pull(cursor);
      for (const { item, version, cursor: next } of result.events) {
        if (next <= cursor) return;
        cursor = next;
        if (item.vaultId !== vaultId) continue;
        await observe(item, version);
      }
      if (result.cursor !== cursor || !result.events.length) return;
      if (!result.more) return cursor;
    }
  }
  const cursor = await snapshot();
  if (!cursor) return;
  const candidates = new Set<string>();
  for (const id of retired) for (const asset of references.get(id) ?? []) candidates.add(asset);
  if (!candidates.size) return;
  async function localHistoryVerified() {
    // Superseded local drafts may never have appeared in the server log.
    for (const row of await store.itemsByVault(vaultId)) {
      if (!row.version || row.version !== versions.get(row.id)) return;
      if (retired.has(row.id) && !row.item.navigation?.purged) return;
      for (const revision of await store.revisions.where("itemId").equals(row.id).toArray()) {
        if (!revision.version) await inspect(revision.item);
      }
    }
    return true;
  }
  await withSyncLock(async () => {
    if (!(await localHistoryVerified())) return;
    for (const [id, ids] of references) {
      if (!retired.has(id)) for (const asset of ids) candidates.delete(asset);
    }
    const ids = [...candidates];
    for (let i = 0; i < ids.length; i += 50) {
      if (
        (await store.queue.count()) ||
        (await store.conflicts.count()) ||
        (await store.meta.where("key").startsWith("purged-draft:").count())
      ) {
        return;
      }
      check();
      if (runtime.dirtyPages.size) return;
      const batch = ids.slice(i, i + 50);
      const { removed } = await api.v1.files.collect({ vaultId, cursor, ids: batch });
      check();
      await store.attachments.bulkDelete(removed.filter((id) => batch.includes(id)));
    }
  });
}
