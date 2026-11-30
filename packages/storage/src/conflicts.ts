import { type EncryptedItem } from "@veylo/shared";
import { type LocalStore, type LocalItem } from "./index";

// Conflict responses describe the current server head, unlike historical pull events.
export async function assertConflictVersion(
  store: LocalStore,
  conflict: { item: EncryptedItem; version: number },
  sentBaseVersion = 0,
): Promise<LocalItem | undefined> {
  const { item, version } = conflict;
  const local = await store.items.get(item.id);
  const pending = await store.queue.where("item.id").equals(item.id).first();
  const current = await store.conflicts.get(item.id);
  if (
    version <
    Math.max(sentBaseVersion, local?.version ?? 0, pending?.baseVersion ?? 0, current?.version ?? 0)
  )
    throw new Error("同期バージョンの巻き戻しを検出しました");
  if (current?.version === version && current.remote.revisionId !== item.revisionId)
    throw new Error("同期データの差し替えを検出しました");
  if (local && local.item.vaultId !== item.vaultId)
    throw new Error("アイテムの保管庫が一致しません");
  const known = await store.revisions.get(item.revisionId);
  if (known?.version && known.version !== version)
    throw new Error("過去の暗号文の再送を検出しました");
  return local;
}
