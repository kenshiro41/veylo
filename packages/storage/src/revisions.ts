import { Dexie, type EntityTable, type Transaction } from "dexie";
import { type EncryptedItem } from "@veylo/shared";

export type HistoryOrderKey = [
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
  localOrder?: number;
  historyOrder?: HistoryOrderKey;
}

export interface RevisionPage {
  revisions: LocalRevision[];
  nextCursor: HistoryCursor | null;
  hasMore: boolean;
  reset: boolean;
}

export function historyEpochKey(itemId: string): string {
  return `history-epoch:${itemId}`;
}

/**
 * Computes the normalized composite key used to read revisions in descending history order.
 *
 * Tie-break contract: when `version ?? baseVersion`, pending flag, `localOrder`, and `updatedAt`
 * are all equal (e.g. legacy rows saved in the same millisecond), ordering breaks ties by `id`
 * descending so pagination stays strictly deterministic within a single descending IDB cursor.
 */
export function computeHistoryOrder(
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

export function withHistoryOrder(revision: Omit<LocalRevision, "historyOrder">): LocalRevision {
  return {
    ...revision,
    historyOrder: computeHistoryOrder(revision),
  };
}

export async function bumpHistoryEpochInMeta(
  metaTable: EntityTable<{ key: string; value: unknown }, "key">,
  itemId: string,
): Promise<number> {
  const key = historyEpochKey(itemId);
  const next = Number((await metaTable.get(key))?.value ?? 0) + 1;
  await metaTable.put({ key, value: next });
  return next;
}

export async function upgradeRevisionsToV3(tx: Transaction): Promise<void> {
  const maxLocalOrders = new Map<string, number>();
  await tx
    .table<LocalRevision, string>("revisions")
    .toCollection()
    .modify((revision) => {
      revision.historyOrder = computeHistoryOrder(revision);
      const current = maxLocalOrders.get(revision.itemId) ?? 0;
      if ((revision.localOrder ?? 0) > current) {
        maxLocalOrders.set(revision.itemId, revision.localOrder ?? 0);
      }
    });
  if (maxLocalOrders.size === 0) return;
  await tx
    .table<{ id: string; localOrder?: number }, string>("items")
    .toCollection()
    .modify((row) => {
      const maxOrder = maxLocalOrders.get(row.id);
      if (maxOrder !== undefined && (row.localOrder ?? 0) < maxOrder) {
        row.localOrder = maxOrder;
      }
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
    const range = store.revisions
      .where("historyOrder")
      .between(lower, upper, true, !effectiveCursor);
    // Dexie Collection#reverse sets cursor direction to "prev" without mutating an array.
    const reverseMethod = "reverse" as const;
    const descending = range[reverseMethod]();
    const rows = await descending.limit(limit + 1).toArray();
    const hasMore = rows.length > limit;
    const revisions = hasMore ? rows.slice(0, limit) : rows;
    const last = revisions.at(-1);
    return {
      revisions,
      nextCursor: hasMore && last ? { key: computeHistoryOrder(last), epoch } : null,
      hasMore,
      reset: stale,
    };
  });
}

export async function resolveNextLocalOrder(
  revisionsTable: EntityTable<LocalRevision, "id">,
  itemId: string,
  knownLocalOrder: number | undefined,
): Promise<number> {
  if (knownLocalOrder !== undefined) return knownLocalOrder + 1;
  let maxOrder = 0;
  await revisionsTable
    .where("itemId")
    .equals(itemId)
    .each((revision) => {
      if ((revision.localOrder ?? 0) > maxOrder) maxOrder = revision.localOrder ?? 0;
    });
  return maxOrder + 1;
}
