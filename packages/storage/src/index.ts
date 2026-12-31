import { Dexie, type EntityTable } from "dexie";
import * as v from "valibot";
import {
  equalRecords,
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
import { superseded, retirePage, readSaveBase } from "./conflicts";
import { copyLegacySnapshot, readLegacySnapshot, resolveLegacyAccount } from "./legacy";
import {
  acknowledgeRevisionRecords,
  assertConfirmedRevisionIdentity,
  confirmRevisionRecord,
  createPendingRevision,
  nextAppliedLocalOrder,
  queryRevisionsPage,
  rebasePendingRevisionRecords,
  upgradeRevisionsToV3,
  writeConfirmedRevisionRecord,
  type HistoryCursor,
  type LocalRevision,
  type RevisionPage,
} from "./revisions";
export * from "./accounts";
export {
  retirePage,
  assertConflictVersion,
  saveConflictDraft,
  StaleLocalRevisionError,
} from "./conflicts";
export {
  latestConfirmedRevision,
  pendingDraftKeyVersion,
  withHistoryOrder,
  type HistoryCursor,
  type LocalRevision,
} from "./revisions";

export type AttachmentQuarantineReason = "unauthenticated" | "foreign-vault" | "corrupt";

interface QuarantinedAttachment {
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
  if (typeof quarantinedAt !== "number" || !Number.isInteger(quarantinedAt) || quarantinedAt < 0) {
    throw new Error("隔離された添付の日時が不正です");
  }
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
  localOrder: number;
}
export interface Conflict {
  id: string;
  local: EncryptedItem;
  remote: EncryptedItem;
  version: number;
}
interface Meta {
  key: string;
  value: unknown;
}
function latestVersion(...records: ({ version: number } | undefined)[]) {
  return Math.max(...records.map((record) => record?.version ?? 0));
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
    this.version(4).stores({ attachments: "id, uploaded, [asset.vaultId+uploaded]" });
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
  async pendingCount(): Promise<number> {
    const [queued, attachments] = await Promise.all([
      this.queue.count(),
      this.attachments.where("uploaded").equals(0).count(),
    ]);
    return queued + attachments;
  }
  async hasPendingForVaults(vaultIds: string[]): Promise<boolean> {
    if (!vaultIds.length) return false;
    const [queued, attachments] = await Promise.all([
      this.queue.where("item.vaultId").anyOf(vaultIds).limit(1).primaryKeys(),
      this.attachments
        .where("[asset.vaultId+uploaded]")
        .anyOf(vaultIds.map((id) => [id, 0]))
        .limit(1)
        .primaryKeys(),
    ]);
    return queued.length > 0 || attachments.length > 0;
  }
  conflictsByVault(vaultId: string): Promise<Conflict[]> {
    return this.conflicts.where("local.vaultId").equals(vaultId).toArray();
  }
  conflictCountByVault(vaultId: string): Promise<number> {
    return this.conflicts.where("local.vaultId").equals(vaultId).count();
  }
  async bundle() {
    const bundle = v.parse(v.optional(keyBundleSchema), (await this.meta.get("bundle"))?.value);
    if (bundle && this.accountId && bundle.id !== this.accountId) {
      throw new Error("保管庫のアカウント識別子が一致しません");
    }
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
  async save(item: EncryptedItem, expectedRevision?: string | null) {
    await this.transaction("rw", [this.items, this.queue, this.revisions], async () => {
      const { previous, pending, baseVersion, localOrder } = await readSaveBase(
        this,
        item.id,
        expectedRevision,
      );
      if (previous?.item.navigation?.purged) throw new Error("完全削除されたページです");
      await this.revisions.put(
        await createPendingRevision(this.revisions, item, pending, { baseVersion, localOrder }),
      );
      await this.items.put({ id: item.id, item, version: previous?.version ?? 0, localOrder });
      await this.queue.where("item.id").equals(item.id).delete();
      await this.queue.put({ id: item.revisionId, baseVersion, item });
    });
  }
  async quarantine(item: EncryptedItem, version: number, cursor?: number) {
    await this.transaction(
      "rw",
      [this.items, this.queue, this.conflicts, this.revisions, this.meta],
      async () => {
        const key = `quarantine:${item.vaultId}:${item.id}`;
        const [rejected, current, conflict] = await Promise.all([
          this.meta.get(key),
          this.items.get(item.id),
          this.conflicts.get(item.id),
          cursor !== undefined && this.rememberHead(item.vaultId, cursor),
        ]);
        const previous = v.parse(quarantineVersionSchema, rejected?.value);
        if (current && current.item.vaultId !== item.vaultId) {
          throw new Error("アイテムの保管庫が一致しません");
        }
        if (version <= latestVersion(current, previous, conflict)) return; // Keep only the latest rejected ciphertext per page, outside usable data and history.
        await this.meta.put({ key, value: { item, version } });
        if (current) {
          const rebasedIds: string[] = [];
          await Promise.all([
            this.items.update(item.id, { version }),
            this.conflicts.delete(item.id),
            this.queue
              .where("item.id")
              .equals(item.id)
              .filter((mutation) => mutation.baseVersion < version)
              .modify((mutation) => {
                mutation.baseVersion = version;
                rebasedIds.push(mutation.id);
              }),
          ]);
          await rebasePendingRevisionRecords(
            { revisions: this.revisions, meta: this.meta },
            { itemId: item.id, revisionIds: rebasedIds, version },
          );
        }
      },
    );
  }
  private async rememberHead(vaultId: string, cursor: number) {
    const key = `sync-head:${vaultId}`;
    const head = Number((await this.meta.get(key))?.value ?? 0);
    if (cursor > head) await this.meta.put({ key, value: cursor });
  }
  private async shouldApply(
    event: SyncEvent,
    current: LocalItem | undefined,
    conflict: Conflict | undefined,
    quarantine: Meta | undefined,
  ) {
    const rejected = v.parse(quarantineVersionSchema, quarantine?.value);
    if (rejected && event.version <= rejected.version) return false;
    const known = await assertConfirmedRevisionIdentity(this.revisions, {
      itemId: event.item.id,
      revisionId: event.item.revisionId,
      version: event.version,
    });
    const remote = conflict && {
      id: conflict.id,
      item: conflict.remote,
      version: conflict.version,
    };
    if (superseded(event, remote, false)) return false;
    if (!current || event.version > current.version) return { known };
    if (event.version < current.version) return false;
    const pending = await this.queue.where("item.id").equals(event.item.id).limit(1).primaryKeys();
    superseded(event, current, pending.length > 0);
    return false;
  }
  async apply(event: SyncEvent) {
    await this.transaction(
      "rw",
      [this.items, this.queue, this.conflicts, this.revisions, this.meta],
      async () => {
        const quarantineKey = `quarantine:${event.item.vaultId}:${event.item.id}`;
        const [current, conflict, quarantine] = await Promise.all([
          this.items.get(event.item.id),
          this.conflicts.get(event.item.id),
          this.meta.get(quarantineKey),
          this.rememberHead(event.item.vaultId, event.cursor),
        ]);
        if (current && current.item.vaultId !== event.item.vaultId) {
          throw new Error("アイテムの保管庫が一致しません");
        }
        const applicable = await this.shouldApply(event, current, conflict, quarantine);
        if (!applicable) return;
        const { known } = applicable;
        if (current?.item.navigation?.purged) throw new Error("完全削除されたページです");
        if (event.item.navigation?.purged) {
          if (!event.item.deleted) throw new Error("不正な完全削除です");
          await retirePage(this, event.item, event.version);
          return;
        }
        const pending = await this.queue
          .where("item.id")
          .equals(event.item.id)
          .filter((mutation) => mutation.id !== event.mutationId)
          .first();
        if (current && pending && current.item.revisionId !== event.item.revisionId) {
          if (event.version <= pending.baseVersion) {
            // A restored draft may not have received its confirmed base snapshot yet.
            await this.items.update(current.id, { version: event.version });
          } else {
            await this.conflicts.put({
              id: event.item.id,
              local: current.item,
              remote: event.item,
              version: event.version,
            });
          }
        } else {
          await this.items.put({
            id: event.item.id,
            item: event.item,
            version: event.version,
            localOrder: nextAppliedLocalOrder(current, known),
          });
        }
        await Promise.all([
          writeConfirmedRevisionRecord(this, known, event.item, event.version),
          this.meta.delete(quarantineKey),
        ]);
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
      if (!equalRecords(current.asset, expectedAsset)) return false;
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

export async function migrateLegacyStore(): Promise<string | null> {
  if (!(await Dexie.exists(LEGACY_DB_NAME))) return null;
  const legacy = new LocalStore(LEGACY_DB_NAME);
  let snapshot: Awaited<ReturnType<typeof readLegacySnapshot>>;
  try {
    snapshot = await readLegacySnapshot(legacy);
  } finally {
    legacy.close();
  }
  const total = Object.values(snapshot).reduce((sum, rows) => sum + rows.length, 0);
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
