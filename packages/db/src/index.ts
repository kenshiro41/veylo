import { type D1Database } from "@cloudflare/workers-types";
import { and, eq, gte, asc, desc, isNull, sql, type SQL } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as v from "valibot";
import { type ItemRepository } from "@veylo/core";
import {
  type Mutation,
  type SyncEvent,
  type NavigationEvent,
  encryptedItemSchema,
  navigationEventSchema,
} from "@veylo/shared";
import { D1AccountRepository } from "./accounts";
import { sessionCondition, vaultAccessCondition } from "./authorization";
import * as schema from "./schema";
import { chargeWrite, handleBudgetError, writeCost } from "./write-budget";
export { D1AccountRepository, type ChallengePurpose } from "./accounts";
export { migrationFiles, replaceAttachment } from "./attachment-migration";
export { replacePersonalRevision } from "./revision-migration";
export { D1PushRepository } from "./push-subscriptions";
export type { AuthFailureScope } from "./auth-rate-limits";
function assertReplay(event: SyncEvent, mutation: Mutation) {
  if (JSON.stringify(event.item) !== JSON.stringify(mutation.item)) {
    throw new Error("MUTATION_REUSE");
  }
}
const pageEventLimit = 100;
const pageByteLimit = 1_000_000;
type HistoryFilter = "navigation" | { pageId: string };
type HistoryEvent<Item> = Omit<SyncEvent, "item"> & { item: Item };
const latestPageCursor = (itemId: string) => sql`(
  select cursor from sync_events where item_id = ${itemId} order by version desc limit 1
)`;
const navigationPrevious = sql<number | null>`case when navigation_changed = 1 then coalesce((
  select prev.cursor from sync_events prev
  where prev.user_id = sync_events.user_id and prev.workspace_id is sync_events.workspace_id
    and prev.navigation_changed = 1 and prev.cursor < sync_events.cursor
  order by prev.cursor desc limit 1
), 0) end`;
const historyItem = sql`${schema.syncEvents.ciphertext}`.mapWith(schema.syncEvents.ciphertext);
const navigationItem = sql`case when json_type(ciphertext, '$.navigation') = 'object'
  and json_extract(ciphertext, '$.navigation.purged') is not 1 then
  json_object('id', item_id, 'vaultId', json_extract(ciphertext, '$.vaultId'),
    'keyVersion', json_extract(ciphertext, '$.keyVersion'), 'deleted',
    json(case when json_extract(ciphertext, '$.deleted') then 'true' else 'false' end),
    'navigation', json_extract(ciphertext, '$.navigation'))
  else ciphertext end`.mapWith((value: string) => {
  const data: unknown = JSON.parse(value);
  const compact = v.safeParse(navigationEventSchema.pipe[1].entries.page, data);
  return compact.success && !compact.output.navigation.purged
    ? compact.output
    : v.parse(encryptedItemSchema, data);
});
function assertHistoryAccess(
  state: { approved: unknown; ownerId: unknown; checkpoint: number | null } | undefined,
  cursor: number,
  filter?: HistoryFilter,
) {
  if (state?.approved !== 1) throw new Error("SESSION_EXPIRED");
  if (state.ownerId === null) throw new Error("ITEM_NOT_FOUND");
  if (cursor === 0) return;
  if (state.checkpoint === null || (filter && state.checkpoint !== cursor)) {
    throw new Error("SYNC_ROLLBACK");
  }
}
function historyResult<Item>(
  rows: {
    approved: unknown;
    ownerId: unknown;
    checkpoint: number | null;
    event: HistoryEvent<Item> | null;
  }[],
  cursor: number,
  filter?: HistoryFilter,
) {
  assertHistoryAccess(rows.at(0), cursor, filter);
  const events = rows.flatMap(({ event }) => (event ? [event] : []));
  const latest = events.at(-1);
  if (!latest) return { events, cursor, more: false };
  const last = typeof filter === "object" ? latest.version : latest.cursor;
  return { events, cursor: last, more: Number(rows.at(-1)?.checkpoint) > last };
}
export const database = (binding: D1Database) => drizzle(binding, { schema, casing: "snake_case" });
export class D1ItemRepository implements ItemRepository {
  private db;
  constructor(
    binding: D1Database,
    private sessionId?: string,
    private membershipId?: string,
  ) {
    this.db = database(binding);
  }
  private membershipMatches(actorId: string, vaultId: string) {
    return this.membershipId === undefined
      ? sql`1`
      : sql`exists (
      select 1 from workspace_members where id = ${this.membershipId}
        and workspace_id = ${vaultId} and user_id = ${actorId})`;
  }
  async push(userId: string, mutation: Mutation, actorId = userId) {
    const e = mutation.item;
    const navigation = JSON.stringify([e.deleted, e.keyVersion, e.navigation]);
    const writableVault = sql`v.id = ${e.vaultId} and v.user_id = ${userId}
      and v.deleted = 0 and v.key_version = ${e.keyVersion}
      and ${vaultAccessCondition(sql`v.user_id`, sql`v.id`, actorId, true)}
      and ${sessionCondition(this.sessionId, actorId)} and ${this.membershipMatches(actorId, e.vaultId)}`;
    // Resolve the page ID globally before checking scope, including for base version zero.
    const ciphertext = JSON.stringify(e);
    const insert = this.db
      .insert(schema.syncEvents)
      .select(sql`select null, v.user_id, v.id, ${mutation.id}, ${e.id},
        ${mutation.baseVersion + 1}, ${ciphertext},
        case when v.kind = 'workspace' then v.id end,
        (previous.cursor is null or ${e.navigation === undefined ? 1 : 0}
          or json_extract(previous.ciphertext, '$.deleted', '$.keyVersion', '$.navigation') is not ${navigation})
      from vaults v left join sync_events previous on previous.cursor = ${latestPageCursor(e.id)}
      where ${writableVault} and coalesce(previous.version, 0) = ${mutation.baseVersion}
        and json_extract(previous.ciphertext, '$.navigation.purged') is not 1
        and ${
          e.navigation?.purged
            ? sql`v.user_id = ${actorId} and v.kind in ('notes','workspace')
          and ${Number(e.deleted)} = 1 and json_extract(previous.ciphertext, '$.deleted') = 1`
            : sql`1`
        }
        and (previous.cursor is null or (previous.user_id = v.user_id and previous.vault_id = v.id))`)
      .onConflictDoNothing({ target: schema.syncEvents.mutationId })
      .returning({
        cursor: schema.syncEvents.cursor,
        version: schema.syncEvents.version,
        navigationPrevious,
      });
    const [inserted] = await this.db
      .batch([
        insert,
        chargeWrite(
          this.db,
          writeCost("event", actorId, e.vaultId, new TextEncoder().encode(ciphertext).length),
        ),
      ])
      .catch(handleBudgetError);
    const saved = inserted.at(0);
    if (saved) {
      const { cursor, version } = saved;
      const event: SyncEvent = { cursor, version, mutationId: mutation.id, item: e };
      return { ok: true as const, event, navigationPrevious: saved.navigationPrevious };
    }
    const replay = await this.db
      .select({
        cursor: schema.syncEvents.cursor,
        mutationId: schema.syncEvents.mutationId,
        version: schema.syncEvents.version,
        ciphertext: schema.syncEvents.ciphertext,
        navigationPrevious,
      })
      .from(schema.syncEvents)
      .where(
        and(
          eq(schema.syncEvents.userId, userId),
          eq(schema.syncEvents.mutationId, mutation.id),
          sql`exists (select 1 from vaults v where ${writableVault})`,
        ),
      )
      .get();
    if (replay) {
      const event: SyncEvent = {
        cursor: replay.cursor,
        mutationId: replay.mutationId,
        version: replay.version,
        item: replay.ciphertext,
      };
      if (event.item.vaultId !== e.vaultId) throw new Error("ITEM_NOT_FOUND");
      assertReplay(event, mutation);
      return { ok: true as const, event, navigationPrevious: replay.navigationPrevious };
    }
    return this.readConflict(userId, actorId, e);
  }
  private async readConflict(userId: string, actorId: string, e: Mutation["item"]) {
    const row = await this.db
      .select({
        keyVersion: schema.vaults.keyVersion,
        writable: vaultAccessCondition(
          sql`${schema.vaults.userId}`,
          e.vaultId,
          actorId,
          true,
        ).mapWith(Boolean),
        current: { item: schema.syncEvents.ciphertext, version: schema.syncEvents.version },
      })
      .from(schema.vaults)
      .leftJoin(
        schema.syncEvents,
        and(
          eq(schema.syncEvents.cursor, latestPageCursor(e.id)),
          eq(schema.syncEvents.userId, userId),
          eq(schema.syncEvents.vaultId, schema.vaults.id),
        ),
      )
      .where(
        and(
          eq(schema.vaults.id, e.vaultId),
          eq(schema.vaults.userId, userId),
          eq(schema.vaults.deleted, false),
          sessionCondition(this.sessionId, actorId),
          this.membershipMatches(actorId, e.vaultId),
          vaultAccessCondition(sql`${schema.vaults.userId}`, e.vaultId, actorId),
        ),
      )
      .get();
    if (!row) {
      await new D1AccountRepository(this.db.$client, this.sessionId).assertAuthorized(actorId);
      throw new Error("ITEM_NOT_FOUND");
    }
    if (!row.writable) throw new Error("WORKSPACE_READ_ONLY");
    if (row.keyVersion !== e.keyVersion) throw new Error("KEY_REFRESH_REQUIRED");
    if (!row.current) throw new Error("ITEM_NOT_FOUND");
    return { ok: false as const, ...row.current };
  }
  private historyScope(
    userId: string | ReturnType<typeof sql>,
    vaultId?: string,
    filter?: HistoryFilter,
  ) {
    return and(
      eq(schema.syncEvents.userId, userId),
      vaultId ? eq(schema.syncEvents.workspaceId, vaultId) : isNull(schema.syncEvents.workspaceId),
      filter === "navigation" ? sql`navigation_changed = 1` : undefined,
      typeof filter === "object" ? eq(schema.syncEvents.itemId, filter.pageId) : undefined,
    );
  }
  async head(userId: string, vaultId?: string, filter?: HistoryFilter) {
    const key = typeof filter === "object" ? schema.syncEvents.version : schema.syncEvents.cursor;
    const row = await this.db
      .select({ cursor: key })
      .from(schema.syncEvents)
      .where(this.historyScope(userId, vaultId, filter))
      .orderBy(desc(key))
      .limit(1)
      .get();
    return row?.cursor ?? 0;
  }
  private historyAccess(userId: string, vaultId?: string) {
    const owner = vaultId
      ? sql`case when ${this.membershipMatches(userId, vaultId)} then (${new D1AccountRepository(this.db.$client).workspaceOwner(userId, vaultId)}) end`
      : sql`${userId}`;
    // Read authorization and the history page share one D1 statement and snapshot.
    return this.db.$with("sync_access").as(
      this.db
        .select({
          approved: sessionCondition(this.sessionId, userId).as("approved"),
          ownerId: owner.as("owner_id"),
        })
        .from(sql`(select 1)`),
    );
  }
  async pullStream(
    userId: string,
    cursor: number,
    vaultId?: string,
    pageId?: string | null,
  ): Promise<{ events: (SyncEvent | NavigationEvent)[]; cursor: number; more: boolean }> {
    if (pageId) {
      return this.pullHistory(userId, cursor, vaultId, {
        filter: { pageId },
        item: historyItem,
      });
    }
    const page = await this.pullHistory(userId, cursor, vaultId, {
      filter: "navigation",
      item: navigationItem,
    });
    const events = page.events.map(({ item, version, cursor: position, mutationId }) =>
      "content" in item
        ? { item, version, cursor: position, mutationId }
        : { page: item, version, cursor: position },
    );
    return { ...page, events };
  }
  pull(userId: string, cursor: number, vaultId?: string) {
    return this.pullHistory(userId, cursor, vaultId, { item: historyItem });
  }
  private async pullHistory<Item>(
    userId: string,
    cursor: number,
    vaultId: string | undefined,
    { filter, item }: { filter?: HistoryFilter; item: SQL<Item> },
  ) {
    const access = this.historyAccess(userId, vaultId);
    const key = typeof filter === "object" ? schema.syncEvents.version : schema.syncEvents.cursor;
    const candidates = this.db
      .select({
        cursor: schema.syncEvents.cursor,
        checkpoint: sql<number>`${key}`.as("checkpoint"),
        size: sql<number>`case when ${key} = ${cursor} then 0
          else length(cast(${item} as blob)) end`.as("size"),
      })
      .from(schema.syncEvents)
      .where(
        and(
          this.historyScope(
            sql`(select owner_id from ${access} where approved = 1)`,
            vaultId,
            filter,
          ),
          gte(key, cursor),
        ),
      )
      .orderBy(asc(key))
      .limit(pageEventLimit + 2) // Allow the previous cursor and one event beyond the page.
      .as("candidates");
    const ordered = sql`(order by ${candidates.checkpoint} rows unbounded preceding)`;
    const page = this.db
      .select({
        cursor: candidates.cursor,
        checkpoint: candidates.checkpoint,
        position:
          sql<number>`count(nullif(${candidates.checkpoint}, ${cursor})) over ${ordered}`.as(
            "position",
          ),
        bytes: sql<number>`sum(${candidates.size}) over ${ordered}`.as("page_bytes"),
      })
      .from(candidates)
      .as("page");
    // Keep the cursors of excluded candidates for rollback and pagination checks.
    // Only eligible events join to ciphertext, allowing one oversized event to make progress.
    const rows = await this.db
      .with(access)
      .select({
        approved: access.approved,
        ownerId: access.ownerId,
        checkpoint: page.checkpoint,
        event: {
          cursor: schema.syncEvents.cursor,
          mutationId: schema.syncEvents.mutationId,
          version: schema.syncEvents.version,
          item,
        },
      })
      .from(access)
      .leftJoin(page, sql`true`)
      .leftJoin(
        schema.syncEvents,
        eq(
          schema.syncEvents.cursor,
          sql`case when
          ${page.position} between 1 and ${pageEventLimit} and
          (${page.position} = 1 or ${page.bytes} <= ${pageByteLimit})
          then ${page.cursor} end`,
        ),
      )
      .orderBy(asc(page.checkpoint));
    return historyResult(rows, cursor, filter);
  }
}
export { schema, eq };
export {
  prepareErasure,
  isErasureAuthorized,
  cancelAuthorizedErasure,
  commitErasure,
  erasureStatus,
} from "./erasure";
export { drainErasure } from "./erasure-drain";
export { retireAttachments } from "./attachment-retirement";
export { reserveAttachment, finishAttachment, deleteAttachmentObject } from "./erasure-drain";
