import type { LocalStore } from "@veylo/storage";
import { api, ApiError } from "@veylo/api-client";
import { conflictSchema, encryptedItemSchema, type EncryptedItem } from "@veylo/shared";
export async function synchronize(
  db: LocalStore,
  transport = api,
  vaultId?: string,
  validate?: (item: EncryptedItem) => Promise<void | boolean>,
) {
  // A browser-wide lock also serializes sync across open tabs.
  const run = async () => {
    const bundle = await db.bundle();
    const queue = await db.queue.toArray();
    for (const mutation of queue) {
      if (vaultId && mutation.item.vaultId !== vaultId) continue;
      const vault = bundle?.vaults.find((v) => v.id === mutation.item.vaultId);
      if (bundle && !vault && !vaultId) throw new Error("不正な保管庫の同期要求を検出しました");
      if (vault && vault.kind !== "notes") continue;
      if (await db.conflicts.get(mutation.item.id)) continue;
      try {
        const queued = await db.queue.get(mutation.id);
        if (!queued) continue;
        const event = await transport.push(queued);
        if (
          event.mutationId !== queued.id ||
          event.item.revisionId !== queued.id ||
          event.item.id !== queued.item.id ||
          event.version !== queued.baseVersion + 1 ||
          JSON.stringify(encryptedItemSchema.parse(event.item)) !==
            JSON.stringify(encryptedItemSchema.parse(queued.item))
        )
          throw new Error("同期応答が送信した変更と一致しません");
        await db.transaction("rw", [db.items, db.queue, db.revisions, db.meta], async () => {
          const headKey = `sync-head:${event.item.vaultId}`;
          const head = Number((await db.meta.get(headKey))?.value ?? 0);
          if (event.cursor > head) await db.meta.put({ key: headKey, value: event.cursor });
          const latest = await db.items.get(mutation.item.id);
          if (latest) await db.items.put({ ...latest, version: event.version });
          await db.queue.delete(mutation.id);
          await db.queue
            .where("item.id")
            .equals(mutation.item.id)
            .modify({ baseVersion: event.version });
          const localOrder = (await db.revisions.get(event.item.revisionId))?.localOrder ?? 0;
          // Saves made during the push follow its version; legacy rows predate localOrder.
          await db.revisions
            .where("itemId")
            .equals(event.item.id)
            .filter((r) => r.version === undefined && (r.localOrder ?? 0) > localOrder)
            .modify({ baseVersion: event.version });
          await db.revisions.update(event.item.revisionId, { version: event.version });
          await db.meta.delete(`quarantine:${event.item.vaultId}:${event.item.id}`);
        });
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        const conflict = conflictSchema.parse(error.data);
        const remote = conflict.item;
        if (remote.id !== mutation.item.id || remote.vaultId !== mutation.item.vaultId)
          throw new Error("同期応答が送信した変更と一致しません");
        const local = await db.items.get(mutation.item.id);
        if (local && conflict.version < local.version)
          throw new Error("同期バージョンの巻き戻しを検出しました");
        const known = await db.revisions.get(remote.revisionId);
        if (known?.version && known.version !== conflict.version)
          throw new Error("過去の暗号文の再送を検出しました");
        if ((await validate?.(remote)) === false) {
          await db.quarantine(remote, conflict.version);
          continue;
        }
        if (local)
          await db.conflicts.put({
            id: mutation.item.id,
            local: local.item,
            remote,
            version: conflict.version,
          });
      }
    }
    const cursorKey =
      vaultId && !bundle?.vaults.some((v) => v.id === vaultId) ? `cursor:${vaultId}` : "cursor";
    const personalScope = !vaultId || bundle?.vaults.some((v) => v.id === vaultId);
    let cursor = Number((await db.meta.get(cursorKey))?.value ?? 0);
    let more = true;
    while (more) {
      const page = await transport.pull(cursor);
      if (page.cursor < cursor || (page.more && page.cursor === cursor))
        throw new Error("同期カーソルの巻き戻しを検出しました");
      if (page.cursor !== (page.events.at(-1)?.cursor ?? cursor))
        throw new Error("同期カーソルがイベントと一致しません");
      const bundle = await db.bundle();
      for (const event of page.events) {
        if (event.cursor <= cursor) throw new Error("同期イベントの順序が不正です");
        if (
          event.cursor > page.cursor ||
          (personalScope
            ? bundle && !bundle.vaults.some((v) => v.id === event.item.vaultId)
            : event.item.vaultId !== vaultId)
        )
          throw new Error("不正な同期イベント");
        if ((await validate?.(event.item)) === false)
          await db.quarantine(event.item, event.version, event.cursor);
        else await db.apply(event);
        cursor = event.cursor;
      }
      cursor = page.cursor;
      more = page.more;
      if (!more) {
        const heads = await db.meta.where("key").startsWith("sync-head:").toArray();
        if (
          heads.some(({ key, value }) => {
            const id = key.slice("sync-head:".length);
            const inScope = personalScope
              ? !bundle || bundle.vaults.some((v) => v.id === id)
              : id === vaultId;
            return inScope && Number(value) > cursor;
          })
        )
          throw new Error("確認済みの同期履歴の欠落を検出しました");
      }
      await db.meta.put({ key: cursorKey, value: cursor });
    }
  };
  if (typeof navigator !== "undefined" && navigator.locks)
    return navigator.locks.request("veylo-sync", run);
  return run();
}
