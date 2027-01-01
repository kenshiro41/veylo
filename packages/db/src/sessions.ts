import { and, eq, ne, isNotNull, or, sql } from "drizzle-orm";
import { SESSION_LIFETIME } from "@veylo/auth";
import { SESSION_ACTIVITY_INTERVAL } from "@veylo/shared";
import {
  databaseNow,
  liveSession,
  liveSessionAlias,
  sessionDeadline,
  sessionIdsCondition,
  sessionKeysCondition,
  supportedDeviceSuite,
  type SessionKeys,
} from "./authorization";
import { deviceRoomSession } from "./device-room-queries";
import {
  deviceApprovalRequests,
  devices,
  erasures,
  passkeys,
  pushSubscriptions,
  sessions,
  vaults,
  workspaceMembers,
} from "./schema";
import { D1WorkspaceGrantRepository } from "./workspace-grants";

type Rotation = {
  userId: string;
  deviceId: string;
  nextId: string;
  credential: { id: string; publicKey: string; counter: number };
  newCounter: number;
  keys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
  enroll: boolean;
  erasureRequestId?: string;
};

export class D1SessionRepository extends D1WorkspaceGrantRepository {
  session(hash: string) {
    return this.db
      .select({ session: sessions, device: devices })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .where(and(eq(sessions.id, hash), liveSession))
      .get();
  }
  approvedSessions(userId: string, sessionIds?: string[]) {
    return this.db
      .select({ id: sessions.id })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .where(
        and(
          eq(sessions.userId, userId),
          liveSession,
          eq(devices.status, "approved"),
          sessionIds && sessionIdsCondition(sessionIds),
        ),
      );
  }
  async approvedRoomRecipients(
    { userId, workspaceId }: { userId: string; workspaceId?: string },
    sessionIds: string[],
    sourceSessionId?: string,
  ): Promise<{ id: string | null; membershipId?: string | null }[]> {
    if (workspaceId) {
      const recipients = this.approvedWorkspaceSessions(workspaceId, sessionIds, true);
      const source =
        sourceSessionId === undefined
          ? sql``
          : sql`select null as id, null as membershipId
        where ${this.roomSessionCondition(sourceSessionId, userId, workspaceId)} union all `;
      return this.db.all<{ id: string | null; membershipId: string | null }>(
        sql`${source}${recipients.getSQL()}`,
      );
    }
    const recipients = this.approvedSessions(userId, sessionIds);
    if (sourceSessionId === undefined) return recipients;
    const approved = this.roomSessionCondition(sourceSessionId, userId, workspaceId);
    // The null row records the source authorization independently of recipient membership.
    return this.db.all<{ id: string | null }>(
      sql`select null as id where ${approved} union all ${recipients.getSQL()}`,
    );
  }
  async removeSessions(userId: string) {
    const [, result] = await this.db.batch([
      this.db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.userId, userId), this.authorized(userId))),
      this.db.delete(sessions).where(and(eq(sessions.userId, userId), this.authorized(userId))),
    ]);
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result;
  }
  async revokeManagedSession(userId: string, managementId: string) {
    if (!this.sessionId) throw new Error("SESSION_EXPIRED");
    const target = and(
      eq(sessions.userId, userId),
      eq(sessions.managementId, managementId),
      ne(sessions.id, this.sessionId),
      liveSession,
      this.authorized(userId),
    );
    const [, result] = await this.db.batch([
      this.db.delete(pushSubscriptions).where(
        and(
          eq(pushSubscriptions.userId, userId),
          sql`device_id in (select device_id from sessions where ${target}
          and not exists (select 1 from sessions s where s.device_id = sessions.device_id
            and s.user_id = sessions.user_id and s.id <> sessions.id and ${liveSessionAlias}))`,
        ),
      ),
      this.db.delete(sessions).where(target),
    ]);
    if (!result.meta.changes) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  listSessions(userId: string) {
    return this.db
      .select({
        managementId: sessions.managementId,
        deviceId: sessions.deviceId,
        expiresAt: sessionDeadline,
        createdAt: sessions.createdAt,
        current: sql`${sessions.id} = ${this.sessionId ?? ""}`.mapWith(Boolean),
      })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), liveSession, this.authorized(userId)));
  }
  approvedWorkspaceSessions(workspaceId: string, sessionIds?: string[], includeMembership = false) {
    return this.db
      .select({
        id: sessions.id,
        ...(includeMembership
          ? { membershipId: sql<string>`${workspaceMembers.id}`.as("membershipId") }
          : {}),
      })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.userId, sessions.userId),
          eq(workspaceMembers.workspaceId, workspaceId),
        ),
      )
      .innerJoin(vaults, eq(vaults.id, workspaceMembers.workspaceId))
      .where(
        and(
          eq(vaults.kind, "workspace"),
          eq(vaults.deleted, false),
          liveSession,
          eq(devices.status, "approved"),
          sessionIds && sessionIdsCondition(sessionIds),
        ),
      );
  }
  deviceRoomSession(sessionId: string, userId: string, deviceId: string) {
    return deviceRoomSession(this.db, sessionId, userId, deviceId);
  }

  async rotateSession(input: Rotation) {
    const { db, sessionId: id } = this;
    if (!id) throw new Error("SESSION_EXPIRED");
    const { userId, deviceId, nextId, keys, credential, newCounter, enroll } = input;
    const { erasureRequestId } = input;
    if (erasureRequestId !== undefined && nextId === id) return false;
    const keyGuard = enroll
      ? sql`d.sign_public_key is null and d.encrypt_public_key is null`
      : sql`d.sign_public_key = ${keys.signPublicKey} and d.encrypt_public_key = ${keys.encryptPublicKey}
        and d.key_fingerprint = ${keys.keyFingerprint}`;
    // The PK replacement is the sole CAS. Each mandatory follow-up affects exactly one row on success.
    const committed = sql`changes() = 1`;
    const [rotation] = await db.batch([
      db
        .update(sessions)
        .set({
          id: nextId,
          familyId: sql`coalesce(${sessions.familyId}, ${sessions.id})`,
          credentialId: credential.id,
          createdAt: databaseNow,
          reauthAt: databaseNow,
          lastActivityAt: null,
          expiresAt: sql`${databaseNow} + ${SESSION_LIFETIME}`,
        })
        .where(
          and(
            eq(sessions.id, id),
            eq(sessions.userId, userId),
            eq(sessions.deviceId, deviceId),
            liveSession,
            erasureRequestId === undefined
              ? undefined
              : sql`exists (
              select 1 from erasures e where e.user_id=${userId} and e.request_id=${erasureRequestId}
              and e.session_id=${id} and e.device_id=${deviceId} and e.management_id=sessions.management_id
              and e.phase='prepared' and e.expires_at>${databaseNow})`,
            sql`exists (select 1 from devices d where d.id = ${deviceId} and d.user_id = ${userId}
        and d.status = 'approved' and ${keyGuard})`,
            sql`exists (select 1 from passkeys p where p.id = ${credential.id}
        and p.user_id = ${userId} and p.public_key = ${credential.publicKey} and p.counter = ${credential.counter})`,
          ),
        ),
      db
        .update(passkeys)
        .set({ counter: newCounter, lastUsedAt: databaseNow })
        .where(and(eq(passkeys.id, credential.id), committed)),
      ...(enroll
        ? [
            db
              .update(devices)
              .set(keys)
              .where(and(eq(devices.id, deviceId), committed)),
          ]
        : []),
      ...(erasureRequestId === undefined
        ? []
        : [
            db
              .update(erasures)
              .set({ phase: "authorized", sessionId: nextId })
              .where(and(eq(erasures.requestId, erasureRequestId), committed)),
          ]),
      // Manual confirmation may require fresh authentication after approval. Never transfer open requests.
      db
        .update(deviceApprovalRequests)
        .set({ sessionId: nextId })
        .where(
          and(
            eq(deviceApprovalRequests.targetDeviceId, deviceId),
            eq(deviceApprovalRequests.userId, userId),
            eq(deviceApprovalRequests.sessionId, id),
            isNotNull(deviceApprovalRequests.receipt),
            committed,
          ),
        ),
    ]);
    return rotation.meta.changes === 1;
  }

  async recordActivity(userId: string) {
    if (!this.sessionId) throw new Error("SESSION_EXPIRED");
    const result = await this.db
      .update(sessions)
      .set({ lastActivityAt: databaseNow })
      .where(
        and(
          eq(sessions.id, this.sessionId),
          this.authorized(userId),
          sql`coalesce(${sessions.lastActivityAt}, ${sessions.createdAt}) <= ${databaseNow} - ${SESSION_ACTIVITY_INTERVAL}`,
        ),
      )
      .run();
    if (!result.meta.changes) await this.assertAuthorized(userId);
    return result.meta.changes;
  }
  async removeSession(hash: string, deviceHash?: string, familyId = hash) {
    // The initial token hash identifies the family across any number of rotations.
    // Only logout may use it, and only alongside the matching device cookie.
    const successor =
      deviceHash &&
      and(
        eq(sessions.familyId, familyId),
        sql`exists (select 1 from devices d where d.id = sessions.device_id
        and d.user_id = sessions.user_id and d.token_hash = ${deviceHash})`,
      );
    const target = or(eq(sessions.id, hash), successor || undefined);
    // If the session was already collected, the active device cookie still identifies
    // its own subscription. Never use another cookie when a session row exists.
    const fallback = deviceHash
      ? sql`device_id in (select id from devices where token_hash = ${deviceHash})
        and not exists (select 1 from sessions where id = ${hash} or family_id = ${familyId})`
      : undefined;
    const [, result] = await this.db.batch([
      this.db
        .delete(pushSubscriptions)
        .where(or(sql`device_id in (select device_id from sessions where ${target})`, fallback)),
      this.db.delete(sessions).where(target),
    ]);
    return result;
  }
  async startSession(input: typeof sessions.$inferInsert) {
    await this.db.batch([
      this.db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, input.deviceId)),
      this.db.insert(sessions).values({ ...input, managementId: crypto.randomUUID() }),
    ]);
  }
  async startPasskeySession(
    input: typeof sessions.$inferInsert & { verifiedKeys: SessionKeys },
    credentialId: string,
    expectedStatus: "approved" | "pending",
    previousSessionId?: string,
  ) {
    // Update lastSeenAt and retire the old session only when this batch inserts a replacement.
    const [inserted] = await this.db.batch([
      this.db.insert(sessions).select(sql`select ${input.id}, ${input.userId}, ${input.deviceId},
        ${input.expiresAt}, ${input.reauthAt}, ${input.createdAt}, ${credentialId}, null, null, ${crypto.randomUUID()}
        from devices
        where id = ${input.deviceId} and user_id = ${input.userId} and status = ${expectedStatus} and ${sessionKeysCondition(input.verifiedKeys)}
        and ${supportedDeviceSuite(input.userId)}
        and exists (select 1 from passkeys where id = ${credentialId} and user_id = ${input.userId})`),
      this.db
        .update(devices)
        .set({ lastSeenAt: Date.now() })
        .where(and(eq(devices.id, input.deviceId), sql`changes() = 1`)),
      ...(previousSessionId
        ? [
            this.db
              .delete(sessions)
              .where(and(eq(sessions.id, previousSessionId), sql`changes() = 1`)),
          ]
        : []),
    ]);
    return inserted.meta.changes > 0;
  }
}
