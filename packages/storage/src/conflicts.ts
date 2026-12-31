import { type EncryptedItem, type SyncEvent } from "@veylo/shared";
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
  const [local, pending, current] = await Promise.all([
    store.items.get(item.id),
    store.queue.where("item.id").equals(item.id).first(),
    store.conflicts.get(item.id),
  ]);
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

function assertLocalRevision(actual: string | null, expected?: string | null) {
  if (expected !== undefined && actual !== expected) throw new StaleLocalRevisionError();
}

export async function readSaveBase(
  store: LocalStore,
  id: string,
  expectedRevision?: string | null,
) {
  const previous = await store.items.get(id);
  assertLocalRevision(previous?.item.revisionId ?? null, expectedRevision);
  const pending = previous && (await store.queue.get(previous.item.revisionId));
  return {
    previous,
    pending,
    baseVersion: pending?.baseVersion ?? previous?.version ?? 0,
    localOrder: (previous?.localOrder ?? 0) + 1,
  };
}

// Unrelated authenticated histories must remain available for explicit conflict resolution.
export async function saveConflictDraft(store: LocalStore, item: EncryptedItem, remote: LocalItem) {
  await store.transaction(
    "rw",
    [store.items, store.queue, store.revisions, store.conflicts],
    async () => {
      const current = await store.items.get(item.id);
      assertLocalRevision(current?.item.revisionId ?? null, remote.item.revisionId);
      if (current?.version !== remote.version) throw new StaleLocalRevisionError();
      const confirmed = await store.revisions.get(remote.item.revisionId);
      if (
        confirmed?.version !== remote.version ||
        remote.version <= 0 ||
        (await store.queue.where("item.id").equals(item.id).count()) > 0 ||
        (await store.conflicts.get(item.id))
      ) {
        throw new Error("ページの変更履歴が一致しません。未送信の変更を確認してください");
      }
      await store.save(item, remote.item.revisionId);
      await store.conflicts.put({
        id: item.id,
        local: item,
        remote: remote.item,
        version: remote.version,
      });
    },
  );
}

export async function retirePage(store: LocalStore, item: EncryptedItem, version: number) {
  const { id, vaultId } = item;
  const pending = await store.queue.where("item.id").equals(id).first();
  await Promise.all([
    pending && store.meta.put({ key: `purged-draft:${vaultId}:${id}`, value: pending }),
    store.queue.where("item.id").equals(id).delete(),
    store.conflicts.delete(id),
    store.revisions.where("itemId").equals(id).delete(),
    store.items.put({ id, item, version, localOrder: 0 }),
    store.meta.bulkDelete([
      `quarantine:${vaultId}:${id}`,
      `navigation:${vaultId}:${id}`,
      `unverified-navigation:${vaultId}:${id}`,
      `unverified:${vaultId}:${id}`,
      `body-receipt:${vaultId}:${id}`,
    ]),
  ]);
  await store.confirmRevision(item, version);
}

export function superseded(
  event: SyncEvent,
  stored: Pick<LocalItem, "id" | "item" | "version"> | undefined,
  pending: boolean,
) {
  if (!stored || event.version > stored.version) return false;
  if (
    event.version === stored.version &&
    !pending &&
    stored.item.revisionId !== event.item.revisionId
  ) {
    throw new Error("同期データの差し替えを検出しました");
  }
  return true;
}
