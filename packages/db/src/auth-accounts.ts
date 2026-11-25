import { D1DeviceRepository } from "./device-accounts";
import { type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { and, eq, gt, lte, sql } from "drizzle-orm";
import { sessionIdsCondition } from "./authorization";
import { users, devices, sessions, passkeys, challenges, workspaceInvitations } from "./schema";

export type ChallengePurpose = typeof challenges.$inferSelect.purpose;
export type Credential = Pick<
  typeof passkeys.$inferInsert,
  "id" | "publicKey" | "counter" | "transports"
> & {
  name?: string;
  deviceType?: string | null;
  backedUp?: boolean;
};

export class D1AuthRepository extends D1DeviceRepository {
  passkey(id: string) {
    return this.db.select().from(passkeys).where(eq(passkeys.id, id)).get();
  }
  passkeyIds(userId: string) {
    return this.db
      .select({ id: passkeys.id })
      .from(passkeys)
      .where(eq(passkeys.userId, userId))
      .all();
  }
  async addPasskey(userId: string, credential: Credential) {
    const result = await this.db
      .insert(passkeys)
      .select(sql`select ${credential.id}, ${userId}, ${credential.publicKey},
        ${credential.counter}, ${JSON.stringify(credential.transports)}, ${Date.now()},
        ${credential.name ?? ""}, ${credential.deviceType ?? null},
        ${Number(credential.backedUp ?? false)}, null
        where ${this.authorized(userId)}`)
      .onConflictDoNothing()
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }
  async addUnlockPasskey(
    userId: string,
    credential: Credential,
    bundle: KeyBundle,
    baseVersion: number,
  ) {
    // Only the credential insert reports a single change. Updating users also runs the vault key trigger.
    const [, inserted] = await this.db.batch([
      this.db
        .update(users)
        .set({ bundle, bundleVersion: baseVersion + 1 })
        .where(
          and(
            eq(users.id, userId),
            eq(users.bundleVersion, baseVersion),
            this.authorized(userId),
            sql`not exists (select 1 from passkeys where id = ${credential.id})`,
          ),
        ),
      this.db.insert(passkeys)
        .select(sql`select ${credential.id}, ${userId}, ${credential.publicKey},
        ${credential.counter}, ${JSON.stringify(credential.transports)}, ${Date.now()},
        ${credential.name ?? ""}, ${credential.deviceType ?? null},
        ${Number(credential.backedUp ?? false)}, null where changes() = 1`),
    ]);
    if (inserted.meta.changes === 0) await this.assertAuthorized(userId);
    return inserted.meta.changes === 1;
  }
  async revokePasskey(
    userId: string,
    id: string,
    current: { bundle: KeyBundle; bundleVersion: number },
  ) {
    const { bundle, bundleVersion } = current;
    const access = bundle.passkeyAccess;
    const credentials = access?.credentials.filter((entry) => entry.id !== id);
    const next =
      access && credentials
        ? keyBundleSchema.parse({ ...bundle, passkeyAccess: { ...access, credentials } })
        : bundle;
    const [, removed] = await this.db.batch([
      this.db
        .update(users)
        .set({ bundle: next, bundleVersion: bundleVersion + 1 })
        .where(
          and(
            eq(users.id, userId),
            eq(users.bundleVersion, bundleVersion),
            this.authorized(userId),
            sql`exists (select 1 from passkeys where id = ${id} and user_id = ${userId})
            and (select count(*) from passkeys where user_id = ${userId}) > 1`,
          ),
        ),
      this.db
        .delete(passkeys)
        .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId), sql`changes() = 1`)),
      this.db
        .delete(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            sql`(${sessions.credentialId} = ${id} or ${sessions.credentialId} is null)`,
            sql`changes() = 1`,
          ),
        ),
    ]);
    if (removed.meta.changes === 0) await this.assertAuthorized(userId);
    return removed.meta.changes === 1;
  }
  session(hash: string) {
    return this.db
      .select({ session: sessions, device: devices })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .where(and(eq(sessions.id, hash), gt(sessions.expiresAt, Date.now())))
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
          gt(sessions.expiresAt, Date.now()),
          eq(devices.status, "approved"),
          sessionIds && sessionIdsCondition(sessionIds),
        ),
      );
  }
  approvedRoomRecipients(
    { userId, workspaceId }: { userId: string; workspaceId?: string },
    sessionIds: string[],
    sourceSessionId?: string,
  ) {
    const recipients = workspaceId
      ? this.approvedWorkspaceSessions(workspaceId, sessionIds)
      : this.approvedSessions(userId, sessionIds);
    if (sourceSessionId === undefined) return recipients;
    const approved = this.roomSessionCondition(sourceSessionId, userId, workspaceId);
    // The null row records the source authorization independently of recipient membership.
    return this.db.all<{ id: string | null }>(
      sql`select null as id where ${approved} union all ${recipients.getSQL()}`,
    );
  }
  async addChallenge(input: typeof challenges.$inferInsert) {
    const result = await this.db
      .insert(challenges)
      .select(sql`select
      ${input.id}, ${input.challenge}, ${input.purpose}, ${input.userId ?? null},
      ${input.sessionId ?? null}, ${input.deviceId}, ${input.expiresAt}
      where ${this.authorized(input.userId ?? "")}`)
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(input.userId ?? "");
    return result;
  }
  async consumeChallenge(hash: string, purpose: ChallengePurpose) {
    return (
      await this.db
        .delete(challenges)
        .where(
          and(
            eq(challenges.id, hash),
            eq(challenges.purpose, purpose),
            gt(challenges.expiresAt, Date.now()),
          ),
        )
        .returning()
        .all()
    ).at(0);
  }
  async advanceCounter(id: string, old: number, next: number) {
    return (
      await this.db
        .update(passkeys)
        .set({ counter: next, lastUsedAt: Date.now() })
        .where(
          and(
            eq(passkeys.id, id),
            eq(passkeys.counter, old),
            this.authorized(sql`${passkeys.userId}`),
          ),
        )
        .returning()
        .all()
    ).at(0);
  }
  async reauthenticate(hash: string) {
    const result = await this.db
      .update(sessions)
      .set({ reauthAt: Date.now() })
      .where(
        and(
          eq(sessions.id, hash),
          sql`exists (select 1 from devices d
        where d.id = sessions.device_id and d.user_id = sessions.user_id and d.status = 'approved')`,
          sql`${sessions.expiresAt} > cast(unixepoch('subsec') * 1000 as integer)`,
        ),
      )
      .run();
    if (result.meta.changes === 0) throw new Error("SESSION_EXPIRED");
    return result;
  }
  removeSession(hash: string) {
    return this.db.delete(sessions).where(eq(sessions.id, hash)).run();
  }
  async removeSessions(userId: string) {
    const result = await this.db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), this.authorized(userId)))
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result;
  }
  removeExpiredAuthData() {
    const now = Date.now();
    return this.db.batch([
      this.db.delete(challenges).where(lte(challenges.expiresAt, now)),
      this.db.delete(sessions).where(lte(sessions.expiresAt, now)),
      this.db.delete(workspaceInvitations).where(lte(workspaceInvitations.expiresAt, now)),
    ]);
  }
  async startSession(input: typeof sessions.$inferInsert) {
    await this.db.batch([
      this.db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, input.deviceId)),
      this.db.insert(sessions).values(input),
    ]);
  }
  async startPasskeySession(input: typeof sessions.$inferInsert, credentialId: string) {
    const [, inserted] = await this.db.batch([
      this.db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, input.deviceId)),
      this.db.insert(sessions).select(sql`select ${input.id}, ${input.userId}, ${input.deviceId},
        ${input.expiresAt}, ${input.reauthAt}, ${input.createdAt}, ${credentialId}
        where exists (select 1 from passkeys where id = ${credentialId} and user_id = ${input.userId})`),
    ]);
    return inserted.meta.changes === 1;
  }
  listSessions(userId: string) {
    return this.db
      .select({
        deviceId: sessions.deviceId,
        expiresAt: sessions.expiresAt,
        createdAt: sessions.createdAt,
      })
      .from(sessions)
      .where(and(eq(sessions.userId, userId), gt(sessions.expiresAt, Date.now())));
  }
}
