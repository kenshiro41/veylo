import Dexie, { type EntityTable } from "dexie";
import type { EncryptedItem, KeyBundle, Mutation, SyncEvent, Attachment } from "@veylo/shared";
export interface LocalItem {
  id: string;
  item: EncryptedItem;
  version: number;
}
export interface Conflict {
  id: string;
  local: EncryptedItem;
  remote: EncryptedItem;
  version: number;
}
export interface Meta {
  key: string;
  value: unknown;
}
export class LocalStore extends Dexie {
  items!: EntityTable<LocalItem, "id">;
  queue!: EntityTable<Mutation, "id">;
  conflicts!: EntityTable<Conflict, "id">;
  revisions!: EntityTable<
    {
      id: string;
      itemId: string;
      item: EncryptedItem;
      version?: number;
      baseVersion?: number;
      localOrder?: number;
    },
    "id"
  >;
  meta!: EntityTable<Meta, "key">;
  attachments!: EntityTable<{ id: string; asset: Attachment; uploaded: number }, "id">;
  constructor(name = "veylo-v1") {
    super(name);
    this.version(1).stores({
      items: "id",
      queue: "id, item.id",
      conflicts: "id",
      revisions: "id, itemId",
      meta: "key",
      attachments: "id, uploaded",
    });
  }
  async bundle() {
    return (await this.meta.get("bundle"))?.value as KeyBundle | undefined;
  }
  async save(item: EncryptedItem) {
    await this.transaction("rw", [this.items, this.queue, this.revisions], async () => {
      const previous = await this.items.get(item.id);
      await this.revisions.put({
        id: item.revisionId,
        itemId: item.id,
        item,
        baseVersion: previous?.version ?? 0,
        localOrder: (await this.revisions.where("itemId").equals(item.id).count()) + 1,
      });
      await this.items.put({ id: item.id, item, version: previous?.version ?? 0 });
      await this.queue.where("item.id").equals(item.id).delete();
      await this.queue.put({ id: item.revisionId, baseVersion: previous?.version ?? 0, item });
    });
  }
  async quarantine(item: EncryptedItem, version: number, cursor?: number) {
    await this.transaction("rw", [this.items, this.queue, this.conflicts, this.meta], async () => {
      const key = `quarantine:${item.vaultId}:${item.id}`;
      const previous = (await this.meta.get(key))?.value as { version: number } | undefined;
      const current = await this.items.get(item.id);
      if (current && current.item.vaultId !== item.vaultId)
        throw new Error("アイテムの保管庫が一致しません");
      const conflict = await this.conflicts.get(item.id);
      if (cursor !== undefined) {
        const headKey = `sync-head:${item.vaultId}`;
        const head = Number((await this.meta.get(headKey))?.value ?? 0);
        if (cursor > head) await this.meta.put({ key: headKey, value: cursor });
      }
      if (version <= Math.max(current?.version ?? 0, previous?.version ?? 0, conflict?.version ?? 0))
        return;
      // Keep only the latest rejected ciphertext per page, outside usable data and history.
      await this.meta.put({ key, value: { item, version } });
      if (current) {
        await this.items.update(item.id, { version });
        await this.queue.where("item.id").equals(item.id).modify({ baseVersion: version });
        await this.conflicts.delete(item.id);
      }
    });
  }
  async apply(event: SyncEvent) {
    await this.transaction(
      "rw",
      [this.items, this.queue, this.conflicts, this.revisions, this.meta],
      async () => {
        const headKey = `sync-head:${event.item.vaultId}`;
        const head = Number((await this.meta.get(headKey))?.value ?? 0);
        if (event.cursor > head) await this.meta.put({ key: headKey, value: event.cursor });
        const current = await this.items.get(event.item.id);
        if (current && current.item.vaultId !== event.item.vaultId)
          throw new Error("アイテムの保管庫が一致しません");
        const quarantineKey = `quarantine:${event.item.vaultId}:${event.item.id}`;
        const rejected = (await this.meta.get(quarantineKey))?.value as
          | { version: number }
          | undefined;
        if (rejected && event.version <= rejected.version) return;
        const known = await this.revisions.get(event.item.revisionId);
        if (known?.version && known.version !== event.version)
          throw new Error("過去の暗号文の再送を検出しました");
        const conflict = await this.conflicts.get(event.item.id);
        if (conflict && event.version <= conflict.version) {
          if (
            event.version === conflict.version &&
            conflict.remote.revisionId !== event.item.revisionId
          )
            throw new Error("同期データの差し替えを検出しました");
          return;
        }
        if (current && event.version <= current.version) {
          if (
            event.version === current.version &&
            !(await this.queue.where("item.id").equals(event.item.id).count()) &&
            current.item.revisionId !== event.item.revisionId
          )
            throw new Error("同期データの差し替えを検出しました");
          return;
        }
        const pending = await this.queue
          .where("item.id")
          .equals(event.item.id)
          .filter((mutation) => mutation.id !== event.mutationId)
          .count();
        if (current && pending && current.item.revisionId !== event.item.revisionId) {
          await this.conflicts.put({
            id: event.item.id,
            local: current.item,
            remote: event.item,
            version: event.version,
          });
        } else {
          await this.items.put({ id: event.item.id, item: event.item, version: event.version });
        }
        await this.revisions.put({
          ...known,
          id: event.item.revisionId,
          itemId: event.item.id,
          item: event.item,
          version: event.version,
        });
        await this.meta.delete(quarantineKey);
      },
    );
  }
}
