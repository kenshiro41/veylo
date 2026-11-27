import { Dexie, type EntityTable } from "dexie";
import { type EncryptedItem } from "@veylo/shared";

export type HistoryOrderKey = [
  itemId: string,
  version: number,
  pending: 0 | 1,
  localOrder: number,
  updatedAt: number,
  id: string,
];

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
  nextCursor: HistoryOrderKey | null;
  hasMore: boolean;
}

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

export function computeUpdatedHistoryOrder(
  current: LocalRevision,
  modifications: object,
): HistoryOrderKey {
  const patch = modifications as Partial<LocalRevision>;
  return computeHistoryOrder({
    id: "id" in patch && patch.id !== undefined ? patch.id : current.id,
    itemId: "itemId" in patch && patch.itemId !== undefined ? patch.itemId : current.itemId,
    item: "item" in patch && patch.item !== undefined ? patch.item : current.item,
    version: "version" in patch ? patch.version : current.version,
    baseVersion: "baseVersion" in patch ? patch.baseVersion : current.baseVersion,
    localOrder: "localOrder" in patch ? patch.localOrder : current.localOrder,
  });
}

export async function queryRevisionsPage(
  revisionsTable: EntityTable<LocalRevision, "id">,
  itemId: string,
  options: { limit?: number; cursor?: HistoryOrderKey } = {},
): Promise<RevisionPage> {
  const limit = Math.max(1, Math.floor(options.limit ?? 30));
  if (options.cursor && options.cursor[0] !== itemId) {
    throw new Error("履歴カーソルが対象ページと一致しません");
  }
  const lower = [itemId, Number.NEGATIVE_INFINITY];
  const upper = options.cursor ? options.cursor : [itemId, Dexie.maxKey];
  const range = revisionsTable.where("historyOrder").between(lower, upper, true, !options.cursor);
  // Dexie Collection#reverse sets cursor direction to "prev" without mutating an array.
  const reverseMethod = "reverse" as const;
  const descending = range[reverseMethod]();
  const rows = await descending.limit(limit + 1).toArray();
  const hasMore = rows.length > limit;
  const revisions = hasMore ? rows.slice(0, limit) : rows;
  const last = revisions.at(-1);
  return {
    revisions,
    nextCursor: hasMore && last ? computeHistoryOrder(last) : null,
    hasMore,
  };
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
