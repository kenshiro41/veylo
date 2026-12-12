import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { type DeviceKeyGrant, type OobApprovalCommit } from "@veylo/shared";
import { databaseNow, liveSessionAlias } from "./authorization";
import { approvalRequestGuard, D1ApprovalRequestRepository } from "./device-approval-requests";
import { hasPendingDevices, revokedDeviceIds } from "./device-room-queries";
import { challenges, deviceKeyGrants, devices, passkeys, sessions, users } from "./schema";

function grantMatchesApproval(
  grant: DeviceKeyGrant,
  targetDeviceId: string,
  approverDeviceId: string,
  expectedAccessKeyVersion: number,
) {
  return (
    grant.targetDeviceId === targetDeviceId &&
    grant.approverDeviceId === approverDeviceId &&
    grant.approverKind === "device" &&
    grant.accessKeyVersion === expectedAccessKeyVersion
  );
}

function recoverGrantMatches(grant: DeviceKeyGrant | undefined, deviceId: string) {
  if (!grant) return true;
  return (
    grant.targetDeviceId === deviceId &&
    grant.approverDeviceId === deviceId &&
    grant.approverKind === "recovery"
  );
}

export class D1DeviceRepository extends D1ApprovalRequestRepository {
  deviceByTokenHash(hash: string) {
    return this.db.select().from(devices).where(eq(devices.tokenHash, hash)).get();
  }

  devicesByTokenHashes(hashes: string[]) {
    if (!hashes.length) return Promise.resolve([]);
    return this.db.select().from(devices).where(inArray(devices.tokenHash, hashes)).all();
  }

  deviceById(userId: string, deviceId: string) {
    return this.db
      .select()
      .from(devices)
      .where(and(eq(devices.id, deviceId), eq(devices.userId, userId)))
      .get();
  }

  listPasskeys(userId: string) {
    return this.db
      .select({
        id: passkeys.id,
        name: passkeys.name,
        deviceType: passkeys.deviceType,
        backedUp: passkeys.backedUp,
        createdAt: passkeys.createdAt,
        lastUsedAt: passkeys.lastUsedAt,
      })
      .from(passkeys)
      .where(eq(passkeys.userId, userId))
      .all();
  }

  approvedDevicesWithKeys(userId: string) {
    return this.db
      .select({
        id: devices.id,
        signPublicKey: devices.signPublicKey,
        encryptPublicKey: devices.encryptPublicKey,
        keyFingerprint: devices.keyFingerprint,
      })
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.status, "approved")))
      .all();
  }

  async enrollDeviceKey(
    userId: string,
    deviceId: string,
    keys: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string },
  ) {
    const result = await this.db
      .update(devices)
      .set(keys)
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.userId, userId),
          isNull(devices.signPublicKey),
          ne(devices.status, "revoked"),
          ne(devices.status, "rejected"),
        ),
      )
      .run();
    return result.meta.changes === 1;
  }

  async approveDevice(
    userId: string,
    targetDeviceId: string,
    input: {
      approverDeviceId: string;
      targetKeyFingerprint: string;
      expectedAccessKeyVersion: number;
      renewApproval?: boolean;
      grant: DeviceKeyGrant;
      oob?: OobApprovalCommit;
    },
  ) {
    if (
      targetDeviceId === input.approverDeviceId ||
      !grantMatchesApproval(
        input.grant,
        targetDeviceId,
        input.approverDeviceId,
        input.expectedAccessKeyVersion,
      )
    ) {
      return false;
    }
    const now = Date.now();
    const approverSessionGuard =
      this.sessionId === undefined
        ? undefined
        : sql`exists (select 1 from sessions s where s.id = ${this.sessionId} and s.user_id = ${userId} and s.device_id = ${input.approverDeviceId})`;
    const updateStmt = this.db
      .update(devices)
      .set(
        input.renewApproval
          ? { approvedByDeviceId: input.approverDeviceId }
          : { status: "approved", approvedAt: now, approvedByDeviceId: input.approverDeviceId },
      )
      .where(
        and(
          eq(devices.id, targetDeviceId),
          eq(devices.userId, userId),
          eq(devices.status, input.renewApproval ? "approved" : "pending"),
          eq(devices.keyFingerprint, input.targetKeyFingerprint),
          isNotNull(devices.signPublicKey),
          isNotNull(devices.encryptPublicKey),
          this.authorized(userId),
          sql`exists (select 1 from devices a where a.id = ${input.approverDeviceId} and a.user_id = ${userId} and a.status = 'approved')`,
          approverSessionGuard,
          approvalRequestGuard(userId, targetDeviceId, input),
          sql`exists (select 1 from users u where u.id = ${userId} and u.access_key_version = ${input.expectedAccessKeyVersion})`,
        ),
      );
    const grantStmt = this.grantInsertStatement(userId, input.grant, sql`changes() = 1`);
    const [updated] = await this.db.batch([
      updateStmt,
      grantStmt,
      ...(input.oob
        ? [
            this.approvalReceiptStatement(userId, targetDeviceId, {
              ...input.oob,
              grantId: input.grant.id,
            }),
          ]
        : []),
    ]);
    if (updated.meta.changes === 0) {
      await this.assertAuthorized(userId);
      return false;
    }
    return true;
  }

  async rejectDevice(userId: string, targetDeviceId: string) {
    const rejectedGuard = sql`exists (select 1 from devices d where d.id = ${targetDeviceId} and d.user_id = ${userId} and d.status = 'rejected')`;
    const [updated] = await this.db.batch([
      this.db
        .update(devices)
        .set({ status: "rejected" })
        .where(
          and(
            eq(devices.id, targetDeviceId),
            eq(devices.userId, userId),
            eq(devices.status, "pending"),
            this.authorized(userId),
          ),
        ),
      this.db
        .delete(sessions)
        .where(
          and(eq(sessions.deviceId, targetDeviceId), eq(sessions.userId, userId), rejectedGuard),
        ),
      this.db
        .delete(deviceKeyGrants)
        .where(
          and(
            eq(deviceKeyGrants.targetDeviceId, targetDeviceId),
            eq(deviceKeyGrants.userId, userId),
            rejectedGuard,
          ),
        ),
    ]);
    if (updated.meta.changes === 0) {
      await this.assertAuthorized(userId);
      return false;
    }
    return true;
  }

  private revokeOtherDevicesOps(userId: string, deviceId: string) {
    const revoked = sql`select id from devices where user_id = ${userId} and status = 'revoked'`;
    return [
      this.db
        .update(devices)
        .set({ status: "revoked" })
        .where(
          and(
            eq(devices.userId, userId),
            ne(devices.id, deviceId),
            ne(devices.status, "revoked"),
            sql`changes() = 1`,
          ),
        ),
      this.db
        .delete(sessions)
        .where(and(eq(sessions.userId, userId), inArray(sessions.deviceId, sql`(${revoked})`))),
      this.db
        .delete(deviceKeyGrants)
        .where(
          and(
            eq(deviceKeyGrants.userId, userId),
            inArray(deviceKeyGrants.targetDeviceId, sql`(${revoked})`),
          ),
        ),
    ] as const;
  }

  async recoverPendingDevice(
    userId: string,
    deviceId: string,
    input: {
      sessionId: string;
      recentFor: number;
      revokeOtherDevices: boolean;
      grant?: DeviceKeyGrant;
      enrollment?: { signPublicKey: string; encryptPublicKey: string; keyFingerprint: string };
    },
  ) {
    if (!recoverGrantMatches(input.grant, deviceId)) return false;
    const pendingValid = sql`exists (
      select 1 from sessions s inner join devices d on d.id = s.device_id
      where s.id = ${input.sessionId} and s.user_id = ${userId} and d.id = ${deviceId}
        and d.user_id = ${userId} and d.status = 'pending'
        and ${liveSessionAlias} and s.reauth_at > ${databaseNow} - ${input.recentFor}
    )`;
    const recoverGuard = input.grant
      ? sql`${pendingValid} and exists (select 1 from users u where u.id = ${userId} and u.access_key_version = ${input.grant.accessKeyVersion})`
      : pendingValid;
    const approveStmt = this.db
      .update(devices)
      .set({
        ...input.enrollment,
        status: "approved",
        approvedAt: databaseNow,
        approvedByDeviceId: deviceId,
      })
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.userId, userId),
          eq(devices.status, "pending"),
          input.enrollment && isNull(devices.signPublicKey),
          recoverGuard,
        ),
      );
    const grantOps = input.grant
      ? [this.grantInsertStatement(userId, input.grant, sql`changes() = 1`)]
      : [];
    // Evaluate the session deadlines once. Crossing a deadline mid-batch must not split recovery.
    const [approved] = await this.db.batch([
      approveStmt,
      ...grantOps,
      ...(input.revokeOtherDevices ? this.revokeOtherDevicesOps(userId, deviceId) : []),
    ]);
    return approved.meta.changes === 1;
  }

  protected grantInsertStatement(
    userId: string,
    grant: DeviceKeyGrant,
    guard: ReturnType<typeof sql>,
  ) {
    return this.db
      .insert(deviceKeyGrants)
      .select(sql`select ${grant.id}, ${userId}, ${grant.targetDeviceId}, ${grant.approverDeviceId},
        ${grant.approverKind}, ${grant.accessKeyVersion}, ${grant.ephemeralPublicKey},
        ${JSON.stringify(grant.wrappedKey)}, ${grant.signature}, ${grant.createdAt}
        where ${guard}`)
      .onConflictDoUpdate({
        target: deviceKeyGrants.targetDeviceId,
        setWhere: eq(deviceKeyGrants.userId, userId),
        set: {
          id: grant.id,
          approverDeviceId: grant.approverDeviceId,
          approverKind: grant.approverKind,
          accessKeyVersion: grant.accessKeyVersion,
          ephemeralPublicKey: grant.ephemeralPublicKey,
          wrappedKey: grant.wrappedKey,
          signature: grant.signature,
          createdAt: grant.createdAt,
        },
      });
  }

  async upsertSelfGrant(userId: string, deviceId: string, grant: DeviceKeyGrant) {
    const guard = sql`${this.authorized(userId)}
      and exists (select 1 from devices d where d.id = ${deviceId} and d.user_id = ${userId} and d.status = 'approved')
      and exists (select 1 from users u where u.id = ${userId} and u.access_key_version = ${grant.accessKeyVersion})`;
    const result = await this.grantInsertStatement(userId, grant, guard).run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }

  async getDeviceGrant(userId: string, deviceId: string) {
    const row = await this.db
      .select({
        grant: {
          id: deviceKeyGrants.id,
          targetDeviceId: deviceKeyGrants.targetDeviceId,
          approverDeviceId: deviceKeyGrants.approverDeviceId,
          approverKind: deviceKeyGrants.approverKind,
          accessKeyVersion: deviceKeyGrants.accessKeyVersion,
          ephemeralPublicKey: deviceKeyGrants.ephemeralPublicKey,
          wrappedKey: deviceKeyGrants.wrappedKey,
          signature: deviceKeyGrants.signature,
          createdAt: deviceKeyGrants.createdAt,
        },
        targetSignPublicKey: devices.signPublicKey,
        targetEncryptPublicKey: devices.encryptPublicKey,
        approverSignPublicKey: sql<string | null>`(
          select a.sign_public_key from devices a
          where a.id = device_key_grants.approver_device_id
            and a.user_id = ${userId}
            and a.approved_at is not null
        )`,
        recoveryPublicKey: users.recoveryPublicKey,
      })
      .from(deviceKeyGrants)
      .innerJoin(
        devices,
        and(eq(devices.id, deviceKeyGrants.targetDeviceId), eq(devices.userId, userId)),
      )
      .innerJoin(users, eq(users.id, deviceKeyGrants.userId))
      .where(
        and(
          eq(deviceKeyGrants.userId, userId),
          eq(deviceKeyGrants.targetDeviceId, deviceId),
          eq(deviceKeyGrants.accessKeyVersion, users.accessKeyVersion),
          eq(devices.status, "approved"),
          this.authorized(userId),
        ),
      )
      .get();
    if (!row?.targetSignPublicKey || !row.targetEncryptPublicKey) return;
    return {
      grant: { ...row.grant, wrappedKey: row.grant.wrappedKey },
      approverSignPublicKey: row.approverSignPublicKey,
      recoveryPublicKey: row.recoveryPublicKey,
      targetSignPublicKey: row.targetSignPublicKey,
      targetEncryptPublicKey: row.targetEncryptPublicKey,
    };
  }

  async hasDeviceGrant(userId: string, deviceId: string) {
    const row = await this.db
      .select({ id: deviceKeyGrants.id })
      .from(deviceKeyGrants)
      .innerJoin(
        devices,
        and(eq(devices.id, deviceKeyGrants.targetDeviceId), eq(devices.userId, userId)),
      )
      .innerJoin(users, eq(users.id, deviceKeyGrants.userId))
      .where(
        and(
          eq(deviceKeyGrants.userId, userId),
          eq(deviceKeyGrants.targetDeviceId, deviceId),
          eq(deviceKeyGrants.accessKeyVersion, users.accessKeyVersion),
          eq(devices.status, "approved"),
        ),
      )
      .get();
    return Boolean(row);
  }

  async setRecoveryPublicKey(userId: string, recoveryPublicKey: string) {
    const result = await this.db
      .update(users)
      .set({ recoveryPublicKey })
      .where(and(eq(users.id, userId), isNull(users.recoveryPublicKey), this.authorized(userId)))
      .run();
    if (result.meta.changes === 0) await this.assertAuthorized(userId);
    return result.meta.changes === 1;
  }

  async addPendingChallenge(input: typeof challenges.$inferInsert) {
    const result = await this.db
      .insert(challenges)
      .select(sql`select ${input.id}, ${input.challenge}, ${input.purpose}, ${input.userId ?? null},
        ${input.sessionId ?? null}, ${input.deviceId}, ${input.expiresAt}
        where exists (select 1 from sessions s inner join devices d on d.id = s.device_id
          where s.id = ${input.sessionId ?? ""} and s.user_id = ${input.userId ?? ""}
          and d.id = ${input.deviceId} and d.user_id = s.user_id and d.status = 'pending'
          and ${liveSessionAlias})`)
      .run();
    return result.meta.changes === 1;
  }

  hasPendingDevices(userId: string) {
    return hasPendingDevices(this.db, userId);
  }

  revokedDeviceIds(userId: string, deviceIds: string[]) {
    return revokedDeviceIds(this.db, userId, deviceIds);
  }
}
