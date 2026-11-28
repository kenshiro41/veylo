import { Dexie, type EntityTable } from "dexie";
import * as v from "valibot";
import {
  eventSchema,
  idSchema,
  type EncryptedItem,
  type Mutation,
  type SyncEvent,
  type Attachment,
  keyBundleSchema,
  recordSchema,
} from "@veylo/shared";
import { LEGACY_DB_NAME, accountDbName, readAccountRegistry, registerAccount } from "./accounts";
import { resolveLegacyAccount } from "./legacy";
import {
  acknowledgeRevisionRecords,
  confirmRevisionRecord,
  queryRevisionsPage,
  resolveNextLocalOrder,
  upgradeRevisionsToV3,
  withHistoryOrder,
  writeConfirmedRevisionRecord,
  type HistoryCursor,
  type LocalRevision,
  type RevisionPage,
} from "./revisions";
export * from "./accounts";
export * from "./revisions";

export type AttachmentQuarantineReason = "unauthenticated" | "foreign-vault" | "corrupt";

export interface QuarantinedAttachment {
  id: string;
  asset: unknown;
  reason: AttachmentQuarantineReason;
  quarantinedAt: number;
}

export const QUARANTINED_ATTACHMENT_PREFIX = "quarantine-attachment:";

function parseQuarantineReason(value: unknown): AttachmentQuarantineReason {
  if (value === "unauthenticated" || value === "foreign-vault" || value === "corrupt") return value;
  throw new Error("隔離された添付の理由が不正です");
}

function parseQuarantinedAttachment(value: unknown): QuarantinedAttachment {
  const entry = v.parse(recordSchema, value);
  const id = v.parse(idSchema, entry.id);
  const reason = parseQuarantineReason(entry.reason);
  const quarantinedAt = entry.quarantinedAt;
  if (typeof quarantinedAt !== "number" || !Number.isInteger(quarantinedAt) || quarantinedAt < 0)
    throw new Error("隔離された添付の日時が不正です");
  return { id, asset: entry.asset, reason, quarantinedAt };
}

const quarantineVersionSchema = v.optional(
  v.pipe(
    recordSchema,
    v.transform((entry) => ({
      version: v.parse(eventSchema.pipe[0].pipe[1].entries.version, entry.version),
    })),
  ),
);

export interface LocalItem {
  id: string;
  item: EncryptedItem;
  version: number;
  localOrder?: number;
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
function assertRevisionVersion(known: number | undefined, incoming: number) {
  if (known && known !== incoming) throw new Error("過去の暗号文の再送を検出しました");
}
function latestVersion(...records: ({ version: number } | undefined)[]) {
  return Math.max(...records.map((record) => record?.version ?? 0));
}
function nextAppliedLocalOrder(
  current: LocalItem | undefined,
  known: LocalRevision | undefined,
): number {
  return current?.localOrder ?? known?.localOrder ?? 0;
}
function superseded(event: SyncEvent, stored: LocalItem | undefined, pending: boolean) {
  if (!stored || event.version > stored.version) return false;
  if (
    event.version === stored.version &&
    !pending &&
    stored.item.revisionId !== event.item.revisionId
  )
    throw new Error("同期データの差し替えを検出しました");
  return true;
}
export class LocalStore extends Dexie {
  items!: EntityTable<LocalItem, "id">;
  queue!: EntityTable<Mutation, "id">;
  conflicts!: EntityTable<Conflict, "id">;
  revisions!: EntityTable<LocalRevision, "id">;
  meta!: EntityTable<Meta, "key">;
  attachments!: EntityTable<{ id: string; asset: Attachment; uploaded: number }, "id">;
  constructor(
    name: string = LEGACY_DB_NAME,
    readonly accountId?: string,
  ) {
    super(name);
    this.version(1).stores({
      items: "id",
      queue: "id, item.id",
      conflicts: "id",
      revisions: "id, itemId",
      meta: "key",
      attachments: "id, uploaded",
    });
    this.version(2).stores({
      items: "id, item.vaultId",
      queue: "id, item.id, item.vaultId",
      conflicts: "id, local.vaultId",
      revisions: "id, itemId",
      meta: "key",
      attachments: "id, uploaded",
    });
    this.version(3)
      .stores({
        items: "id, item.vaultId",
        queue: "id, item.id, item.vaultId",
        conflicts: "id, local.vaultId",
        revisions: "id, itemId, historyOrder",
        meta: "key",
        attachments: "id, uploaded",
      })
      .upgrade(upgradeRevisionsToV3);
  }
  itemsByVault(vaultId: string): Promise<LocalItem[]> {
    return this.items.where("item.vaultId").equals(vaultId).toArray();
  }
  itemsByIds(ids: string[]): Promise<(LocalItem | undefined)[]> {
    return this.items.bulkGet(ids);
  }
  async itemVaultIds(): Promise<string[]> {
    return v.parse(v.array(idSchema), await this.items.orderBy("item.vaultId").uniqueKeys());
  }
  queueByVault(vaultId: string): Promise<Mutation[]> {
    return this.queue.where("item.vaultId").equals(vaultId).toArray();
  }
  conflictsByVault(vaultId: string): Promise<Conflict[]> {
    return this.conflicts.where("local.vaultId").equals(vaultId).toArray();
  }
  conflictCountByVault(vaultId: string): Promise<number> {
    return this.conflicts.where("local.vaultId").equals(vaultId).count();
  }
  async bundle() {
    const bundle = v.parse(v.optional(keyBundleSchema), (await this.meta.get("bundle"))?.value);
    if (bundle && this.accountId && bundle.id !== this.accountId)
      throw new Error("保管庫のアカウント識別子が一致しません");
    return bundle;
  }
  revisionsPage(
    itemId: string,
    options: { limit?: number; cursor?: HistoryCursor } = {},
  ): Promise<RevisionPage> {
    return queryRevisionsPage(
      { db: this, revisions: this.revisions, meta: this.meta },
      itemId,
      options,
    );
  }
  confirmRevision(item: EncryptedItem, version: number): Promise<void> {
    return confirmRevisionRecord({ revisions: this.revisions, meta: this.meta }, item, version);
  }
  acknowledgeRevision(itemId: string, revisionId: string, version: number): Promise<void> {
    return acknowledgeRevisionRecords(this.revisions, this.meta, { itemId, revisionId, version });
  }
  async save(item: EncryptedItem) {
    await this.transaction("rw", [this.items, this.queue, this.revisions], async () => {
      const previous = await this.items.get(item.id);
      const localOrder = await resolveNextLocalOrder(this.revisions, item.id, previous?.localOrder);
      await this.revisions.put(
        withHistoryOrder({
          id: item.revisionId,
          itemId: item.id,
          item,
          baseVersion: previous?.version ?? 0,
          localOrder,
        }),
      );
      await this.items.put({ id: item.id, item, version: previous?.version ?? 0, localOrder });
      await this.queue.where("item.id").equals(item.id).delete();
      await this.queue.put({ id: item.revisionId, baseVersion: previous?.version ?? 0, item });
    });
  }
  async quarantine(item: EncryptedItem, version: number, cursor?: number) {
    await this.transaction("rw", [this.items, this.queue, this.conflicts, this.meta], async () => {
      const key = `quarantine:${item.vaultId}:${item.id}`;
      const previous = v.parse(quarantineVersionSchema, (await this.meta.get(key))?.value);
      const current = await this.items.get(item.id);
      if (current && current.item.vaultId !== item.vaultId)
        throw new Error("アイテムの保管庫が一致しません");
      const conflict = await this.conflicts.get(item.id);
      if (cursor !== undefined) await this.rememberHead(item.vaultId, cursor);
      if (version <= latestVersion(current, previous, conflict)) return; // Keep only the latest rejected ciphertext per page, outside usable data and history.
      await this.meta.put({ key, value: { item, version } });
      if (current) {
        await this.items.update(item.id, { version });
        await this.queue.where("item.id").equals(item.id).modify({ baseVersion: version });
        await this.conflicts.delete(item.id);
      }
    });
  }
  private async rememberHead(vaultId: string, cursor: number) {
    const key = `sync-head:${vaultId}`;
    const head = Number((await this.meta.get(key))?.value ?? 0);
    if (cursor > head) await this.meta.put({ key, value: cursor });
  }
  private async shouldApply(event: SyncEvent, current: LocalItem | undefined) {
    const rejected = v.parse(
      quarantineVersionSchema,
      (await this.meta.get(`quarantine:${event.item.vaultId}:${event.item.id}`))?.value,
    );
    if (rejected && event.version <= rejected.version) return false;
    const known = await this.revisions.get(event.item.revisionId);
    assertRevisionVersion(known?.version, event.version);
    const conflict = await this.conflicts.get(event.item.id);
    const remote = conflict && {
      id: conflict.id,
      item: conflict.remote,
      version: conflict.version,
    };
    if (superseded(event, remote, false)) return false;
    if (!current || event.version > current.version) return { known };
    if (event.version < current.version) return false;
    const pending = await this.queue.where("item.id").equals(event.item.id).count();
    superseded(event, current, pending > 0);
    return false;
  }
  async apply(event: SyncEvent) {
    await this.transaction(
      "rw",
      [this.items, this.queue, this.conflicts, this.revisions, this.meta],
      async () => {
        await this.rememberHead(event.item.vaultId, event.cursor);
        const current = await this.items.get(event.item.id);
        if (current && current.item.vaultId !== event.item.vaultId)
          throw new Error("アイテムの保管庫が一致しません");
        const quarantineKey = `quarantine:${event.item.vaultId}:${event.item.id}`;
        const applicable = await this.shouldApply(event, current);
        if (!applicable) return;
        const { known } = applicable;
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
          await this.items.put({
            id: event.item.id,
            item: event.item,
            version: event.version,
            localOrder: nextAppliedLocalOrder(current, known),
          });
        }
        await writeConfirmedRevisionRecord(
          { revisions: this.revisions, meta: this.meta },
          known,
          event.item,
          event.version,
        );
        await this.meta.delete(quarantineKey);
      },
    );
  }
  async cacheAttachment(asset: Attachment) {
    await this.transaction("rw", [this.attachments, this.meta], async () => {
      const existing = await this.attachments.get(asset.id);
      if (existing?.uploaded === 0) return;
      await this.attachments.put({ id: asset.id, asset, uploaded: 1 });
      await this.meta.delete(`${QUARANTINED_ATTACHMENT_PREFIX}${asset.id}`);
    });
  }
  async quarantineAttachment(
    id: string,
    expectedAsset: unknown,
    reason: AttachmentQuarantineReason,
  ) {
    return this.transaction("rw", [this.attachments, this.meta], async () => {
      const current = await this.attachments.get(id);
      if (!current || current.uploaded !== 1) return false;
      if (JSON.stringify(current.asset) !== JSON.stringify(expectedAsset)) return false;
      await this.meta.put({
        key: `${QUARANTINED_ATTACHMENT_PREFIX}${id}`,
        value: { id, asset: current.asset, reason, quarantinedAt: Date.now() },
      });
      await this.attachments.delete(id);
      return true;
    });
  }
  async quarantinedAttachments(): Promise<QuarantinedAttachment[]> {
    const rows = await this.meta.where("key").startsWith(QUARANTINED_ATTACHMENT_PREFIX).toArray();
    return rows.map((row) => parseQuarantinedAttachment(row.value));
  }
  async clearQuarantinedAttachment(id: string) {
    await this.meta.delete(`${QUARANTINED_ATTACHMENT_PREFIX}${id}`);
  }
}

export function createAccountStore(accountId: string): LocalStore {
  return new LocalStore(accountDbName(accountId), accountId);
}

export async function deleteAccountStore(accountId: string): Promise<void> {
  await Dexie.delete(accountDbName(accountId));
}

async function readLegacySnapshot(legacy: LocalStore) {
  const [items, queue, conflicts, revisions, meta, attachments] = await Promise.all([
    legacy.items.toArray(),
    legacy.queue.toArray(),
    legacy.conflicts.toArray(),
    legacy.revisions.toArray(),
    legacy.meta.toArray(),
    legacy.attachments.toArray(),
  ]);
  return { items, queue, conflicts, revisions, meta, attachments };
}

async function copyLegacySnapshot(
  target: LocalStore,
  snapshot: Awaited<ReturnType<typeof readLegacySnapshot>>,
) {
  if ((await target.meta.get("migratedFromLegacy"))?.value === true) return;
  const counts = await Promise.all([
    target.items.count(),
    target.queue.count(),
    target.conflicts.count(),
    target.revisions.count(),
    target.meta.count(),
    target.attachments.count(),
  ]);
  if (counts.some((count) => count > 0))
    throw new Error("移行先のアカウントストレージに既存データが存在します");
  await target.transaction(
    "rw",
    [
      target.items,
      target.queue,
      target.conflicts,
      target.revisions,
      target.meta,
      target.attachments,
    ],
    async () => {
      await target.items.bulkPut(snapshot.items);
      await target.queue.bulkPut(snapshot.queue);
      await target.conflicts.bulkPut(snapshot.conflicts);
      await target.revisions.bulkPut(snapshot.revisions.map(withHistoryOrder));
      await target.meta.bulkPut(snapshot.meta);
      await target.attachments.bulkPut(snapshot.attachments);
      await target.meta.put({ key: "migratedFromLegacy", value: true });
    },
  );
}

export async function migrateLegacyStore(): Promise<string | null> {
  if (!(await Dexie.exists(LEGACY_DB_NAME))) return null;
  const legacy = new LocalStore(LEGACY_DB_NAME);
  let snapshot: Awaited<ReturnType<typeof readLegacySnapshot>>;
  try {
    snapshot = await readLegacySnapshot(legacy);
  } finally {
    legacy.close();
  }
  const total =
    snapshot.items.length +
    snapshot.queue.length +
    snapshot.conflicts.length +
    snapshot.revisions.length +
    snapshot.meta.length +
    snapshot.attachments.length;
  if (total === 0) {
    await Dexie.delete(LEGACY_DB_NAME);
    return null;
  }
  const { accountId, kind } = resolveLegacyAccount(snapshot.meta);
  const target = createAccountStore(accountId);
  try {
    await copyLegacySnapshot(target, snapshot);
  } finally {
    target.close();
  }
  registerAccount(accountId, kind, !readAccountRegistry().pendingLogoutAccountId);
  await Dexie.delete(LEGACY_DB_NAME);
  return accountId;
}
