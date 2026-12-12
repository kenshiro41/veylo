import { type EncryptedItem } from "@veylo/shared";
import { type Conflict, type LocalStore, type LocalItem } from "./index";
import { assertConfirmedRevisionIdentity } from "./revisions";

function assertConflictIdentity(
  { item, version }: { item: EncryptedItem; version: number },
  local: LocalItem | undefined,
  current: Conflict | undefined,
) {
  if (current?.version === version && current.remote.revisionId !== item.revisionId) {
    throw new Error("同期データの差し替えを検出しました");
  }
  if (local && local.item.vaultId !== item.vaultId) {
    throw new Error("アイテムの保管庫が一致しません");
  }
}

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
  const floor = Math.max(
    sentBaseVersion,
    local?.version ?? 0,
    pending?.baseVersion ?? 0,
    current?.version ?? 0,
  );
  if (version < floor) throw new Error("同期バージョンの巻き戻しを検出しました");
  assertConflictIdentity(conflict, local, current);
  await assertConfirmedRevisionIdentity(store.revisions, {
    itemId: item.id,
    revisionId: item.revisionId,
    version,
  });
  return local;
}

export class StaleLocalRevisionError extends Error {
  constructor() {
    super("保存前にページが更新されました");
  }
}

export function assertLocalRevision(actual: string | null, expected?: string | null) {
  if (expected !== undefined && actual !== expected) throw new StaleLocalRevisionError();
}
