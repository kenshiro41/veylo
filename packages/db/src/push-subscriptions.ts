import type { D1Database } from "@cloudflare/workers-types";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  databaseNow,
  liveSessionAlias,
  sessionCondition,
  vaultAccessCondition,
} from "./authorization";
import { pushSubscriptions, type sessions } from "./schema";

type Session = Pick<typeof sessions.$inferSelect, "id" | "deviceId" | "userId">;
type Subscription = typeof pushSubscriptions.$inferSelect;
type Mention = { senderId: string; sessionId: string; workspaceId: string; pageId: string };

function approved({ id, deviceId, userId }: Session) {
  return sql`exists (select 1 from sessions s join devices d on d.id = s.device_id
    where s.id = ${id} and s.device_id = ${deviceId} and s.user_id = ${userId}
    and d.user_id = s.user_id and d.status = 'approved' and ${liveSessionAlias})`;
}

function owned(session: Session) {
  return and(
    eq(pushSubscriptions.deviceId, session.deviceId),
    eq(pushSubscriptions.userId, session.userId),
    approved(session),
  );
}

function mayMention(userId: string, { senderId, sessionId, workspaceId, pageId }: Mention) {
  return sql`${senderId} <> ${userId} and ${sessionCondition(sessionId, senderId)}
    and exists (select 1 from workspaces w join vaults v on v.id = w.id
      where w.id = ${workspaceId} and v.deleted = 0
      and ${vaultAccessCondition(sql`w.owner_id`, workspaceId, senderId, true)}
      and ${vaultAccessCondition(sql`w.owner_id`, workspaceId, userId)}
      and (select e.workspace_id = w.id and json_extract(e.ciphertext, '$.deleted') = 0
        from sync_events e where e.item_id = ${pageId} order by e.version desc limit 1))`;
}

export class D1PushRepository {
  private readonly db;
  constructor(binding: D1Database) {
    this.db = drizzle(binding, { casing: "snake_case" });
  }

  async endpoint(session: Session): Promise<string | null> {
    const row = await this.db
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions)
      .where(owned(session))
      .get();
    return row?.endpoint ?? null;
  }

  async subscribe(
    session: Session,
    input: Pick<Subscription, "endpoint" | "p256dh" | "auth">,
  ): Promise<boolean> {
    const { endpoint, p256dh, auth } = input;
    const result = await this.db
      .insert(pushSubscriptions)
      .select(sql`select ${session.deviceId}, ${session.userId}, ${endpoint}, ${p256dh}, ${auth}, ${databaseNow}, ${databaseNow}
        where ${approved(session)} and not exists (select 1 from push_subscriptions
          where endpoint = ${endpoint} and device_id <> ${session.deviceId})`)
      .onConflictDoUpdate({
        target: pushSubscriptions.deviceId,
        set: { endpoint, p256dh, auth, updatedAt: sql`max(updated_at + 1, ${databaseNow})` },
      })
      .run();
    return result.meta.changes === 1;
  }

  unsubscribe(session: Session) {
    return this.db.delete(pushSubscriptions).where(owned(session)).run();
  }

  // An old delivery may finish after the browser has renewed its subscription.
  expired(subscription: Subscription) {
    return this.db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.deviceId, subscription.deviceId),
          eq(pushSubscriptions.endpoint, subscription.endpoint),
          eq(pushSubscriptions.updatedAt, subscription.updatedAt),
        ),
      )
      .run();
  }

  async recipients(userId: string, mention?: Mention): Promise<Subscription[]> {
    return this.db
      .select()
      .from(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, userId),
          sql`exists (select 1 from devices d where d.id = ${pushSubscriptions.deviceId}
        and d.user_id = ${userId} and d.status = 'approved')`,
          mention && mayMention(userId, mention),
        ),
      );
  }
}
