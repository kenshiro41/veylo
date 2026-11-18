import { type Mutation, type SyncEvent } from "@veylo/shared";
import { type D1Database } from "@cloudflare/workers-types";
import { drizzle } from "drizzle-orm/d1";
import { and, eq, gte, asc, inArray, sql } from "drizzle-orm";
import { type ItemRepository } from "@veylo/core";
import { sessionCondition } from "./authorization";
import { D1AccountRepository } from "./accounts";
import * as schema from "./schema";
export { D1AccountRepository, type ChallengePurpose } from "./accounts";
function assertReplay(event: SyncEvent, mutation: Mutation) {
  if (JSON.stringify(event.item) !== JSON.stringify(mutation.item))
    throw new Error("MUTATION_REUSE");
}
const pageEventLimit = 100;
function pageSize(sizes: { size: number }[]) {
  let count = 0;
  let bytes = 0;
  for (const row of sizes.slice(0, pageEventLimit)) {
    if (count > 0 && bytes + row.size > 1_000_000) break;
    bytes += row.size;
    count++;
  }
  return count;
}
export const database = (binding: D1Database) => drizzle(binding, { schema, casing: "snake_case" });
export class D1ItemRepository implements ItemRepository {
  private db;
  constructor(
    binding: D1Database,
    private sessionId?: string,
  ) {
    this.db = database(binding);
  }
  private event(userId: string, mutationId: string, authorized: ReturnType<typeof sql>) {
    return this.db
      .select()
      .from(schema.syncEvents)
      .where(
        and(
          eq(schema.syncEvents.userId, userId),
          eq(schema.syncEvents.mutationId, mutationId),
          sql`(changes() = 1 or ${authorized})`,
        ),
      );
  }
  async push(userId: string, mutation: Mutation, actorId = userId) {
    const e = mutation.item;
    const row = {
      id: e.id,
      userId,
      vaultId: e.vaultId,
      revisionId: e.revisionId,
      cryptoVersion: e.cryptoVersion,
      keyVersion: e.keyVersion,
      version: mutation.baseVersion + 1,
      updatedAt: e.updatedAt,
      deleted: e.deleted,
      ciphertext: e,
    };
    const authorized = sql`exists (select 1 from vaults v where v.id = ${e.vaultId}
      and v.user_id = ${userId} and v.deleted = 0 and v.key_version = ${e.keyVersion}
      and (v.user_id = ${actorId} or exists (select 1 from workspace_members m
        where m.workspace_id = v.id and m.user_id = ${actorId})))
      and ${sessionCondition(this.sessionId, actorId)}`;
    const fresh = sql`not exists (select 1 from sync_events
      where mutation_id = ${mutation.id} and user_id = ${userId})`;
    const write =
      mutation.baseVersion === 0
        ? this.db
            .insert(schema.items)
            .select(sql`select ${e.id}, ${userId}, ${e.vaultId},
        ${e.revisionId}, ${e.cryptoVersion}, ${e.keyVersion}, ${row.version}, ${e.updatedAt},
        ${Number(e.deleted)}, ${JSON.stringify(e)} where ${fresh} and ${authorized}`)
            .onConflictDoNothing()
        : this.db
            .update(schema.items)
            .set(row)
            .where(
              and(
                eq(schema.items.id, e.id),
                eq(schema.items.userId, userId),
                eq(schema.items.vaultId, e.vaultId),
                eq(schema.items.version, mutation.baseVersion),
                fresh,
                authorized,
              ),
            );
    // The trigger records history during the CAS. Replays check current authorization in the batch.
    const [, events] = await this.db.batch([write, this.event(userId, mutation.id, authorized)]);
    const saved = events.at(0);
    if (saved) {
      const event: SyncEvent = {
        cursor: saved.cursor,
        mutationId: saved.mutationId,
        version: saved.version,
        item: saved.ciphertext,
      };
      if (event.item.vaultId !== e.vaultId) throw new Error("ITEM_NOT_FOUND");
      assertReplay(event, mutation);
      return { ok: true as const, event };
    }
    return this.readConflict(userId, actorId, e);
  }
  private async readConflict(userId: string, actorId: string, e: Mutation["item"]) {
    await new D1AccountRepository(this.db.$client, this.sessionId).assertAuthorized(actorId);
    const row = await this.db
      .select({
        keyVersion: schema.vaults.keyVersion,
        current: { item: schema.items.ciphertext, version: schema.items.version },
      })
      .from(schema.vaults)
      .leftJoin(
        schema.items,
        and(
          eq(schema.items.id, e.id),
          eq(schema.items.userId, userId),
          eq(schema.items.vaultId, schema.vaults.id),
        ),
      )
      .where(
        and(
          eq(schema.vaults.id, e.vaultId),
          eq(schema.vaults.userId, userId),
          eq(schema.vaults.deleted, false),
          sql`(${schema.vaults.userId} = ${actorId} or exists (select 1 from workspace_members m
        where m.workspace_id = ${e.vaultId} and m.user_id = ${actorId}))`,
        ),
      )
      .get();
    if (!row) throw new Error("ITEM_NOT_FOUND");
    if (row.keyVersion !== e.keyVersion) throw new Error("KEY_REFRESH_REQUIRED");
    if (!row.current) throw new Error("ITEM_NOT_FOUND");
    return { ok: false as const, ...row.current };
  }
  async pull(userId: string, cursor: number, vaultId?: string) {
    const scope = and(
      eq(schema.syncEvents.userId, userId),
      // For sparse shared scopes the indexed item list bounds the cost of filtering other events.
      vaultId
        ? sql`${schema.syncEvents.itemId} in (select i.id from items i
          inner join vaults v on v.id = i.vault_id where v.id = ${vaultId})`
        : sql`exists (select 1 from items i inner join vaults v on v.id = i.vault_id
          where i.id = ${schema.syncEvents.itemId} and v.user_id = ${userId} and v.kind != 'workspace')`,
    );
    const candidates = await this.db
      .select({
        cursor: schema.syncEvents.cursor,
        size: sql<number>`case when ${schema.syncEvents.cursor} = ${cursor} then 0
          else length(cast(${schema.syncEvents.ciphertext} as blob)) end`,
      })
      .from(schema.syncEvents)
      .where(and(scope, gte(schema.syncEvents.cursor, cursor)))
      .orderBy(asc(schema.syncEvents.cursor))
      .limit(pageEventLimit + 2); // Allow the previous cursor and one event beyond the page.
    if (cursor > 0 && candidates.length === 0) throw new Error("SYNC_ROLLBACK");
    const sizes = candidates[0]?.cursor === cursor ? candidates.slice(1) : candidates;
    const count = pageSize(sizes);
    // Fetch only the immutable event rows whose scope and byte budget were checked above.
    const rows = count
      ? await this.db
          .select()
          .from(schema.syncEvents)
          .where(
            inArray(
              schema.syncEvents.cursor,
              sizes.slice(0, count).map((row) => row.cursor),
            ),
          )
          .orderBy(asc(schema.syncEvents.cursor))
      : [];
    const events = rows.map((r) => ({
      cursor: r.cursor,
      mutationId: r.mutationId,
      version: r.version,
      item: r.ciphertext,
    }));
    return { events, cursor: events.at(-1)?.cursor ?? cursor, more: sizes.length > count };
  }
}
export { schema, eq, and, sql };
