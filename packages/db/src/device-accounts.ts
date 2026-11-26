import { and, eq, gt, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { type DeviceKeyGrant } from "@veylo/shared";
import { deviceIdsCondition } from "./authorization";
import { challenges, deviceKeyGrants, devices, passkeys, sessions, users } from "./schema";
import { D1VaultRepository } from "./vaults";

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

export class D1DeviceRepository extends D1VaultRepository {
  deviceByTokenHash(hash: string) {
    return this.db.select().from(devices).where(eq(devices.tokenHash, hash)).get();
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
    )
      return false;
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
          sql`exists (select 1 from users u where u.id = ${userId} and u.access_key_version = ${input.expectedAccessKeyVersion})`,
        ),
      );
    const [updated] = await this.db.batch([
      updateStmt,
      this.grantInsertStatement(userId, input.grant, sql`changes() = 1`),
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

  private revokeOtherDevicesOps(userId: string, deviceId: string, guard: ReturnType<typeof sql>) {
    return [
      this.db
        .update(devices)
        .set({ status: "revoked" })
        .where(
          and(
            eq(devices.userId, userId),
            ne(devices.id, deviceId),
            ne(devices.status, "revoked"),
            guard,
          ),
        ),
      this.db
        .delete(sessions)
        .where(and(eq(sessions.userId, userId), ne(sessions.deviceId, deviceId), guard)),
      this.db
        .delete(deviceKeyGrants)
        .where(
          and(
            eq(deviceKeyGrants.userId, userId),
            ne(deviceKeyGrants.targetDeviceId, deviceId),
            guard,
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
      now?: number;
    },
  ) {
    if (!recoverGrantMatches(input.grant, deviceId)) return false;
    const now = input.now ?? Date.now();
    const pendingValid = sql`exists (
      select 1 from sessions s inner join devices d on d.id = s.device_id
      where s.id = ${input.sessionId} and s.user_id = ${userId} and d.id = ${deviceId}
        and d.user_id = ${userId} and d.status = 'pending'
        and s.expires_at > ${now} and s.reauth_at >= ${now - input.recentFor}
    )`;
    const recoverGuard = input.grant
      ? sql`${pendingValid} and exists (select 1 from users u where u.id = ${userId} and u.access_key_version = ${input.grant.accessKeyVersion})`
      : pendingValid;
    const approveStmt = this.db
      .update(devices)
      .set({ status: "approved", approvedAt: now, approvedByDeviceId: deviceId })
      .where(
        and(
          eq(devices.id, deviceId),
          eq(devices.userId, userId),
          eq(devices.status, "pending"),
          recoverGuard,
        ),
      );
    const grantOps = input.grant
      ? [this.grantInsertStatement(userId, input.grant, sql`changes() = 1`)]
      : [];
    const results = input.revokeOtherDevices
      ? await this.db.batch([
          ...this.revokeOtherDevicesOps(userId, deviceId, recoverGuard),
          approveStmt,
          ...grantOps,
        ])
      : await this.db.batch([approveStmt, ...grantOps]);
    const approveIndex = input.revokeOtherDevices ? 3 : 0;
    return (results[approveIndex]?.meta.changes ?? 0) === 1;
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
    const now = Date.now();
    const result = await this.db
      .insert(challenges)
      .select(sql`select ${input.id}, ${input.challenge}, ${input.purpose}, ${input.userId ?? null},
        ${input.sessionId ?? null}, ${input.deviceId}, ${input.expiresAt}
        where exists (select 1 from sessions s inner join devices d on d.id = s.device_id
          where s.id = ${input.sessionId ?? ""} and s.user_id = ${input.userId ?? ""}
          and d.id = ${input.deviceId} and d.user_id = s.user_id and d.status = 'pending'
          and s.expires_at > ${now})`)
      .run();
    return result.meta.changes === 1;
  }

  deviceRoomSession(sessionId: string, userId: string, deviceId: string) {
    return this.db
      .select({
        status: devices.status,
        hasPending: sql<number>`exists (select 1 from devices p where p.user_id = ${userId} and p.status = 'pending')`,
      })
      .from(sessions)
      .innerJoin(
        devices,
        and(eq(sessions.deviceId, devices.id), eq(sessions.userId, devices.userId)),
      )
      .where(
        and(
          eq(sessions.id, sessionId),
          eq(sessions.userId, userId),
          eq(sessions.deviceId, deviceId),
          gt(sessions.expiresAt, Date.now()),
        ),
      )
      .get();
  }

  async hasPendingDevices(userId: string) {
    const row = await this.db
      .select({ id: devices.id })
      .from(devices)
      .where(and(eq(devices.userId, userId), eq(devices.status, "pending")))
      .limit(1)
      .get();
    return Boolean(row);
  }

  async revokedDeviceIds(userId: string, deviceIds: string[]) {
    if (!deviceIds.length) return [];
    const rows = await this.db
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.userId, userId),
          eq(devices.status, "revoked"),
          deviceIdsCondition(deviceIds),
        ),
      )
      .all();
    return rows.map((row) => row.id);
  }
}
