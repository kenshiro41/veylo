import { and, eq, gt, lte, sql } from "drizzle-orm";
import { type KeyBundle } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import {
  type KeyUpdateOptions,
  grantUpdateConditions,
  migrateDevice,
  keyUpdateSet,
  ownedVaultsCondition,
} from "./account-keys";
import { type RegisterInput, registerAccount } from "./account-registration";
import { stageRegistrationKeyHistory } from "./account-registration-history";
import {
  type AuthFailureReserveInput,
  clearAuthFailures,
  hasBlockedAuthFailure,
  reserveAuthFailureAttempt,
} from "./auth-rate-limits";
import { sessionIdsCondition, sessionKeysCondition, type SessionKeys } from "./authorization";
import { readCompromise, recordCompromise } from "./compromise";
import { revokeDeviceCleanupStatements } from "./device-revocation-queries";
import {
  users,
  devices,
  sessions,
  passkeys,
  challenges,
  deviceKeyGrants,
  deviceApprovalRequests,
  workspaceInvitations,
  registrationKeyHistory,
  authFailureLimits,
} from "./schema";
import { D1WorkspaceGrantRepository } from "./workspace-grants";
export type ChallengePurpose = typeof challenges.$inferSelect.purpose;
function canChangeDevice(status: string, action: "approve" | "revoke") {
  return (
    status !== "revoked" && status !== "rejected" && (action !== "approve" || status === "pending")
  );
}
export class D1AccountRepository extends D1WorkspaceGrantRepository {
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
  register(input: RegisterInput) {
    return registerAccount(this.db, input);
  }
  stageRegistrationHistory(bundleId: string, challengeId: string, segments: KeyHistorySegment[]) {
    return stageRegistrationKeyHistory(this.db, bundleId, challengeId, segments);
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
  async reauthenticate(hash: string, verifiedKeys: SessionKeys) {
    const result = await this.db
      .update(sessions)
      .set({ reauthAt: Date.now() })
      .where(
        and(
          eq(sessions.id, hash),
          sql`exists (select 1 from devices d
        where d.id = sessions.device_id and d.user_id = sessions.user_id and d.status = 'approved'
        and ${sessionKeysCondition(verifiedKeys)})`,
          sql`${sessions.expiresAt} > cast(unixepoch('subsec') * 1000 as integer)`,
        ),
      )
      .run();
    if (result.meta.changes === 0) throw new Error("SESSION_EXPIRED");
    return result;
  }
  deviceByToken(userId: string, hash: string) {
    return this.db
      .select()
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.tokenHash, hash)))
      .get();
  }
  async addDevice(input: typeof devices.$inferInsert) {
    return (await this.db.insert(devices).values(input).returning().all()).at(0);
  }
  updateDeviceName(userId: string, deviceId: string, name: string) {
    return this.db
      .update(devices)
      .set({ name })
      .where(
        and(
          eq(devices.userId, userId),
          eq(devices.id, deviceId), // Pending devices may refresh their display name, but a lost session cannot.
          this.sessionId === undefined
            ? undefined
            : sql`exists (select 1 from sessions s
          where s.id = ${this.sessionId} and s.user_id = ${userId} and s.device_id = ${deviceId}
          and s.expires_at > cast(unixepoch('subsec') * 1000 as integer)
          and ${devices.status} <> 'revoked')`,
        ),
      )
      .run();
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
      this.db.delete(registrationKeyHistory).where(lte(registrationKeyHistory.expiresAt, now)),
      this.db.delete(deviceApprovalRequests).where(lte(deviceApprovalRequests.expiresAt, now)),
      this.db.delete(sessions).where(lte(sessions.expiresAt, now)),
      this.db.delete(workspaceInvitations).where(lte(workspaceInvitations.expiresAt, now)),
      this.db.delete(authFailureLimits).where(lte(authFailureLimits.windowEndsAt, now)),
    ]);
  }
  async startSession(input: typeof sessions.$inferInsert) {
    await this.db.batch([
      this.db.update(devices).set({ lastSeenAt: Date.now() }).where(eq(devices.id, input.deviceId)),
      this.db.insert(sessions).values(input),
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
        ${input.expiresAt}, ${input.reauthAt}, ${input.createdAt}, ${credentialId}
        from devices
        where id = ${input.deviceId} and user_id = ${input.userId} and status = ${expectedStatus} and ${sessionKeysCondition(input.verifiedKeys)}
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
    return inserted.meta.changes === 1;
  }
  async updateKeys(
    userId: string,
    bundle: KeyBundle,
    baseVersion: number,
    options?: KeyUpdateOptions,
  ) {
    const setValues = keyUpdateSet(bundle, baseVersion, options);
    const whereClause = and(
      eq(users.id, userId),
      eq(users.bundleVersion, baseVersion),
      this.authorized(userId),
      ...grantUpdateConditions(userId, options),
      sql`not exists (
        select 1 from json_each(${JSON.stringify(bundle.passkeyAccess?.credentials ?? [])}) as entry
        where not exists (select 1 from passkeys
          where user_id = ${userId} and id = json_extract(entry.value, '$.id'))
      )`,
      ownedVaultsCondition(userId, bundle),
    );
    if (!options?.grants) {
      const result = (
        await this.db.update(users).set(setValues).where(whereClause).returning().all()
      ).at(0);
      if (!result) await this.assertAuthorized(userId);
      return result;
    }
    return this.updateKeysWithGrants(userId, setValues, whereClause, options);
  }
  async fenceKeyVersion(userId: string, baseVersion: number) {
    const where = and(
      eq(users.id, userId),
      eq(users.bundleVersion, baseVersion),
      this.authorized(userId),
    );
    const updated = (
      await this.db
        .update(users)
        .set({ bundleVersion: baseVersion + 1 })
        .where(where)
        .returning()
        .all()
    ).at(0);
    if (updated) return updated;
    await this.assertAuthorized(userId);
    return this.account(userId);
  }
  private async updateKeysWithGrants(
    userId: string,
    setValues: ReturnType<typeof keyUpdateSet>,
    whereClause: ReturnType<typeof and>,
    options: KeyUpdateOptions,
  ) {
    const grants = options.grants ?? [];
    const grantInserts = grants.map((grant, index) =>
      this.grantInsertStatement(
        userId,
        grant,
        index === 0 ? sql`changes() = 1` : sql`changes() > 0`,
      ),
    );
    const cleanup =
      options.nextAccessKeyVersion === undefined
        ? []
        : [
            this.db
              .delete(deviceKeyGrants)
              .where(
                and(
                  eq(deviceKeyGrants.userId, userId),
                  sql`${deviceKeyGrants.accessKeyVersion} < ${options.nextAccessKeyVersion}`,
                  grantInserts.length ? sql`changes() > 0` : sql`changes() = 1`,
                ),
              ),
          ];
    const [updated] = await this.db.batch([
      this.db.update(users).set(setValues).where(whereClause),
      ...migrateDevice(this.db, userId, options, this.sessionId),
      ...grantInserts,
      ...cleanup,
    ]);
    if (updated.meta.changes === 0) {
      await this.assertAuthorized(userId);
      return;
    }
    return this.account(userId);
  }
  listDevices(userId: string) {
    const now = Date.now();
    return this.db
      .select({
        id: devices.id,
        name: devices.name,
        status: devices.status,
        createdAt: devices.createdAt,
        lastSeenAt: devices.lastSeenAt,
        signPublicKey: devices.signPublicKey,
        encryptPublicKey: devices.encryptPublicKey,
        keyFingerprint: devices.keyFingerprint,
        approvedAt: devices.approvedAt,
        approvedByDeviceId: devices.approvedByDeviceId,
        sessionCount: sql<number>`(select count(*) from sessions s where s.device_id = devices.id and s.user_id = devices.user_id and s.expires_at > ${now})`,
      })
      .from(devices)
      .where(eq(devices.userId, userId));
  }
  private async handleDeviceChangeMiss(userId: string, revokingApproved: boolean): Promise<false> {
    await this.assertAuthorized(userId);
    if (revokingApproved) throw new Error("LAST_APPROVED_DEVICE");
    return false;
  }
  async startCompromise(userId: string) {
    const result = await recordCompromise(this.db, userId, this.authorized(userId)).run();
    if (!result.meta.changes) await this.assertAuthorized(userId);
  }

  compromiseStatus(userId: string) {
    return readCompromise(this.db, userId, this.authorized(userId));
  }

  async changeDevice(userId: string, id: string, action: "approve" | "revoke", compromise = false) {
    const current = await this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.userId, userId)))
      .get();
    if (!current || !canChangeDevice(current.status, action)) return false;
    const revokingApproved = action === "revoke" && current.status === "approved";
    const updateStmt = this.db
      .update(devices)
      .set({ status: action === "approve" ? "approved" : "revoked" })
      .where(
        and(
          eq(devices.id, id),
          eq(devices.userId, userId),
          eq(devices.status, current.status),
          this.authorized(userId), // Check in the UPDATE so concurrent revocations cannot remove every approved device.
          revokingApproved
            ? sql`exists (select 1 from devices as other where other.user_id = ${userId}
                and other.id <> ${id} and other.status = 'approved')`
            : undefined,
        ),
      );
    const cleanup = [];
    if (compromise) {
      cleanup.push(recordCompromise(this.db, userId, sql`changes() = 1`));
    }
    if (action === "revoke") cleanup.push(...revokeDeviceCleanupStatements(this.db, userId, id));
    const [updated] = await this.db.batch([updateStmt, ...cleanup]);
    if (updated.meta.changes === 0) return this.handleDeviceChangeMiss(userId, revokingApproved);
    return true;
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
  hasBlockedAuthFailure(keyHashes: string[], now?: number) {
    return hasBlockedAuthFailure(this.db, keyHashes, now);
  }
  reserveAuthFailure(input: AuthFailureReserveInput) {
    return reserveAuthFailureAttempt(this.db, input);
  }
  clearAuthFailures(keyHashes: string[]) {
    return clearAuthFailures(this.db, keyHashes);
  }
}
