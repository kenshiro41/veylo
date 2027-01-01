import type { D1Database } from "@cloudflare/workers-types";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { SyncEvent } from "@veylo/shared";
import { sessionCondition } from "./authorization";
import { syncEvents } from "./schema";
import { chargeWrite, handleBudgetError, writeCost } from "./write-budget";

// A migration changes no cursor, mutation identity, navigation ordering or page version.
export async function replacePersonalRevision(
  binding: D1Database,
  session: { userId: string; id: string },
  event: SyncEvent,
  previous: { keyVersion: number; iv: string },
) {
  const { userId, id } = session;
  const { item } = event;
  const db = drizzle(binding, { casing: "snake_case" });
  const update = db
    .update(syncEvents)
    .set({ ciphertext: item })
    .where(
      and(
        sessionCondition(id, userId),
        eq(syncEvents.userId, userId),
        isNull(syncEvents.workspaceId),
        eq(syncEvents.cursor, event.cursor),
        eq(syncEvents.version, event.version),
        eq(syncEvents.mutationId, event.mutationId),
        eq(syncEvents.itemId, item.id),
        eq(syncEvents.vaultId, item.vaultId),
        sql`exists (select 1 from vaults v join users u on u.id=v.user_id
      where v.user_id=${userId} and v.id=${item.vaultId} and v.kind='notes' and v.deleted=0
      and u.min_device_suite=2 and v.key_version=${item.keyVersion})
      and json_extract(ciphertext,'$.keyVersion')=${previous.keyVersion}
      and ${previous.keyVersion}<${item.keyVersion}
      and json_extract(ciphertext,'$.content.iv')=${previous.iv}
      and json_extract(ciphertext,'$.updatedAt')=${item.updatedAt}
      and json_extract(ciphertext,'$.deleted')=${Number(item.deleted)}
      and coalesce(json_type(ciphertext,'$.navigation')='object',0)= ${Number(!!item.navigation)}
      and coalesce(json_extract(ciphertext,'$.navigation.purged'),0)=${Number(!!item.navigation?.purged)}
      and (${Number(!!item.navigation?.purged)}=1 or exists (
        select 1 from sync_events newer where newer.item_id=${item.id} and newer.version>${event.version}))`,
      ),
    )
    .returning({ cursor: syncEvents.cursor });
  const cost = writeCost(
    "event",
    userId,
    item.vaultId,
    new TextEncoder().encode(JSON.stringify(item)).length,
  );
  const [rows] = await db.batch([update, chargeWrite(db, cost)]).catch(handleBudgetError);
  return rows.length === 1;
}
