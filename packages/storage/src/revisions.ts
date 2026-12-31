import { Dexie, type EntityTable, type Transaction } from "dexie";
import { type EncryptedItem, type Mutation } from "@veylo/shared";

type HistoryOrderKey = [
  itemId: string,
  version: number,
  pending: 0 | 1,
  localOrder: number,
  updatedAt: number,
  id: string,
];

export interface HistoryCursor {
  key: HistoryOrderKey;
  epoch: number;
}

export interface LocalRevision {
  id: string;
  itemId: string;
  item: EncryptedItem;
  version?: number;
  baseVersion?: number;
  // Immutable earliest CAS base for this revision; null for a restored snapshot with unknown origin.
  initialBaseVersion?: number | null;
  // Earliest key generation of an unconfirmed draft carried across local edits.
  draftKeyVersion?: number;
  localOrder?: number;
  historyOrder: HistoryOrderKey;
}

type LocalRevisionInput = Omit<LocalRevision, "historyOrder">;

export interface RevisionPage {
  revisions: LocalRevision[];
  nextCursor: HistoryCursor | null;
  hasMore: boolean;
  reset: boolean;
}

function historyEpochKey(itemId: string): string {
  return `history-epoch:${itemId}`;
}

/**
 * Computes the normalized composite key used to read revisions in descending history order.
 *
 * Tie-break contract: when `version ?? baseVersion`, pending flag, `localOrder`, and `updatedAt`
 * are all equal (e.g. legacy rows saved in the same millisecond), ordering breaks ties by `id`
 * descending so pagination stays strictly deterministic within a single descending IDB cursor.
 */
function computeHistoryOrder(
  revision: Pick<
    LocalRevision,
    "id" | "itemId" | "item" | "version" | "baseVersion" | "localOrder"
  >,
): HistoryOrderKey {
  return [
    revision.itemId,
    revision.version ?? revision.baseVersion ?? 0,
    revision.version === undefined ? 1 : 0,
    revision.localOrder ?? 0,
    revision.item.updatedAt,
    revision.id,
  ];
}

export function withHistoryOrder(revision: LocalRevisionInput): LocalRevision {
  return {
    ...revision,
    historyOrder: computeHistoryOrder(revision),
  };
}

function sameHistoryOrder(a: HistoryOrderKey, b: HistoryOrderKey): boolean {
  return (
    a[0] === b[0] &&
    a[1] === b[1] &&
    a[2] === b[2] &&
    a[3] === b[3] &&
    a[4] === b[4] &&
    a[5] === b[5]
  );
}

async function bumpHistoryEpochInMeta(
  metaTable: EntityTable<{ key: string; value: unknown }, "key">,
  itemId: string,
): Promise<number> {
  const key = historyEpochKey(itemId);
  const next = Number((await metaTable.get(key))?.value ?? 0) + 1;
  await metaTable.put({ key, value: next });
  return next;
}

export async function pendingDraftKeyVersion(
  revisions: EntityTable<LocalRevision, "id">,
  item: EncryptedItem,
): Promise<number> {
  const revision = await revisions.get(item.revisionId);
  if (revision?.version !== undefined) return item.keyVersion;
  if (revision?.draftKeyVersion !== undefined) return revision.draftKeyVersion;
  if (item.keyVersion === 1) return item.keyVersion;
  // Recover provenance from revisions written before the explicit marker was introduced.
  const history = await revisions.where("itemId").equals(item.id).toArray();
  const confirmedOrder = history.reduce(
    (order, row) => (row.version === undefined ? order : Math.max(order, row.localOrder ?? 0)),
    0,
  );
  return history.reduce((version, row) => {
    if (row.version !== undefined || (row.localOrder ?? 0) < confirmedOrder) return version;
    return Math.min(version, row.draftKeyVersion ?? row.item.keyVersion);
  }, item.keyVersion);
}

async function nextDraftKeyVersion(
  revisions: EntityTable<LocalRevision, "id">,
  item: EncryptedItem,
  pending: Mutation | undefined,
) {
  if (!pending || item.keyVersion === 1) return item.keyVersion;
  const revision = await revisions.get(pending.id);
  if (revision?.version !== undefined) return item.keyVersion;
  return Math.min(item.keyVersion, await pendingDraftKeyVersion(revisions, pending.item));
}

export async function createPendingRevision(
  revisions: EntityTable<LocalRevision, "id">,
  item: EncryptedItem,
  pending: Mutation | undefined,
  { baseVersion, localOrder }: { baseVersion: number; localOrder: number },
): Promise<LocalRevision> {
  const draftKeyVersion = await nextDraftKeyVersion(revisions, item, pending);
  return withHistoryOrder({
    id: item.revisionId,
    itemId: item.id,
    item,
    baseVersion,
    initialBaseVersion: baseVersion,
    ...(item.keyVersion > 1 ? { draftKeyVersion } : {}),
    localOrder,
  });
}

export function latestConfirmedRevision(
  revisions: EntityTable<LocalRevision, "id">,
  item: { id: string; vaultId: string },
): Promise<LocalRevision | undefined> {
  return revisions
    .where("historyOrder")
    .between([item.id, 0], [item.id, Dexie.maxKey])
    .reverse()
    .filter((revision) => revision.version !== undefined && revision.item.vaultId === item.vaultId)
    .first();
}

export async function assertConfirmedRevisionIdentity(
  revisions: EntityTable<LocalRevision, "id">,
  target: { itemId: string; revisionId: string; version: number },
): Promise<LocalRevision | undefined> {
  const { itemId, revisionId, version } = target;
  // The pending flag separates confirmed versions from drafts with the same baseVersion.
  const [known, confirmed] = await Promise.all([
    revisions.get(revisionId),
    revisions
      .where("historyOrder")
      .between([itemId, version, 0], [itemId, version, 1], true, false)
      .primaryKeys(),
  ]);
  if (known?.version && known.version !== version) {
    throw new Error("過去の暗号文の再送を検出しました");
  }
  if (
    known?.version === undefined &&
    typeof known?.initialBaseVersion === "number" &&
    version <= known.initialBaseVersion
  ) {
    throw new Error("未送信ページの基準版と同期応答が一致しません");
  }
  if (confirmed.some((id) => id !== revisionId)) {
    throw new Error("同期データの差し替えを検出しました");
  }
  return known;
}

export async function writeConfirmedRevisionRecord(
  tables: {
    revisions: EntityTable<LocalRevision, "id">;
    meta: EntityTable<{ key: string; value: unknown }, "key">;
  },
  known: LocalRevision | undefined,
  item: EncryptedItem,
  version: number,
): Promise<void> {
  const next = withHistoryOrder({
    ...known,
    id: item.revisionId,
    itemId: item.id,
    item,
    version,
  });
  await tables.revisions.put(next);
  if (known && !sameHistoryOrder(known.historyOrder, next.historyOrder)) {
    await bumpHistoryEpochInMeta(tables.meta, item.id);
  }
}

export async function confirmRevisionRecord(
  tables: {
    revisions: EntityTable<LocalRevision, "id">;
    meta: EntityTable<{ key: string; value: unknown }, "key">;
  },
  item: EncryptedItem,
  version: number,
): Promise<void> {
  const known = await assertConfirmedRevisionIdentity(tables.revisions, {
    itemId: item.id,
    revisionId: item.revisionId,
    version,
  });
  await writeConfirmedRevisionRecord(tables, known, item, version);
}

export async function rebasePendingRevisionRecords(
  tables: {
    revisions: EntityTable<LocalRevision, "id">;
    meta: EntityTable<{ key: string; value: unknown }, "key">;
  },
  target: { itemId: string; revisionIds: string[]; version: number },
): Promise<void> {
  const { itemId, revisionIds, version } = target;
  if (!revisionIds.length) return;
  const changed = await tables.revisions
    .where("id")
    .anyOf(revisionIds)
    .filter((r) => r.version === undefined && (r.baseVersion ?? 0) < version)
    .modify((r) => {
      r.baseVersion = version;
      r.historyOrder = computeHistoryOrder(r);
    });
  if (changed) await bumpHistoryEpochInMeta(tables.meta, itemId);
}

export async function acknowledgeRevisionRecords(
  revisionsTable: EntityTable<LocalRevision, "id">,
  metaTable: EntityTable<{ key: string; value: unknown }, "key">,
  target: { itemId: string; revisionId: string; version: number },
): Promise<void> {
  const { itemId, revisionId, version } = target;
  const acknowledged = await assertConfirmedRevisionIdentity(revisionsTable, target);
  const localOrder = acknowledged?.localOrder ?? 0; // Saves made during the push follow its version; legacy rows predate localOrder.
  await revisionsTable
    .where("itemId")
    .equals(itemId)
    .filter(
      (r) =>
        r.version === undefined &&
        (r.localOrder ?? 0) > localOrder &&
        (r.baseVersion ?? 0) < version,
    )
    .modify((r) => {
      r.baseVersion = version;
      r.historyOrder = computeHistoryOrder(r);
    });
  if (acknowledged) {
    await revisionsTable.update(revisionId, {
      version,
      historyOrder: computeHistoryOrder({ ...acknowledged, version }),
    });
  }
  await bumpHistoryEpochInMeta(metaTable, itemId);
}

export function nextAppliedLocalOrder(
  current: { localOrder: number } | undefined,
  known: Pick<LocalRevision, "localOrder"> | undefined,
): number {
  return current?.localOrder ?? known?.localOrder ?? 0;
}

export async function upgradeRevisionsToV3(tx: Transaction): Promise<void> {
  const maxLocalOrders = new Map<string, number>();
  await tx
    .table<LocalRevisionInput & { historyOrder?: HistoryOrderKey }, string>("revisions")
    .toCollection()
    .modify((revision) => {
      revision.historyOrder = computeHistoryOrder(revision);
      const current = maxLocalOrders.get(revision.itemId) ?? 0;
      if ((revision.localOrder ?? 0) > current) {
        maxLocalOrders.set(revision.itemId, revision.localOrder ?? 0);
      }
    });
  // Initialize localOrder on every existing item (including remote-only pages without localOrder in revisions).
  await tx
    .table<{ id: string; localOrder?: number }, string>("items")
    .toCollection()
    .modify((row) => {
      const maxOrder = maxLocalOrders.get(row.id) ?? 0;
      row.localOrder = Math.max(row.localOrder ?? 0, maxOrder);
    });
}

export async function queryRevisionsPage(
  store: {
    db: Dexie;
    revisions: EntityTable<LocalRevision, "id">;
    meta: EntityTable<{ key: string; value: unknown }, "key">;
  },
  itemId: string,
  options: { limit?: number; cursor?: HistoryCursor } = {},
): Promise<RevisionPage> {
  const limit = Math.max(1, Math.floor(options.limit ?? 30));
  if (options.cursor && options.cursor.key[0] !== itemId) {
    throw new Error("履歴カーソルが対象ページと一致しません");
  }
  return store.db.transaction("r", [store.revisions, store.meta], async () => {
    const epoch = Number((await store.meta.get(historyEpochKey(itemId)))?.value ?? 0);
    const stale = options.cursor !== undefined && options.cursor.epoch !== epoch;
    const effectiveCursor = stale ? undefined : options.cursor;
    const lower = [itemId, Number.NEGATIVE_INFINITY];
    const upper = effectiveCursor ? effectiveCursor.key : [itemId, Dexie.maxKey];
    const rows = await store.revisions
      .where("historyOrder")
      .between(lower, upper, true, !effectiveCursor)
      .reverse()
      .limit(limit + 1)
      .toArray();
    const hasMore = rows.length > limit;
    const revisions = hasMore ? rows.slice(0, limit) : rows;
    const last = revisions.at(-1);
    return {
      revisions,
      nextCursor: hasMore && last ? { key: last.historyOrder, epoch } : null,
      hasMore,
      reset: stale,
    };
  });
}
