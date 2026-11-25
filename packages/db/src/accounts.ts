import { D1AuthRepository, type Credential } from "./auth-accounts";
import { type DeviceKeyGrant, type KeyBundle } from "@veylo/shared";
import { and, eq, sql } from "drizzle-orm";
import { users, devices, sessions, passkeys, vaultKeys, vaults, deviceKeyGrants } from "./schema";
export type { ChallengePurpose } from "./auth-accounts";

function canChangeDevice(status: string, action: "approve" | "revoke") {
  return (
    status !== "revoked" && status !== "rejected" && (action !== "approve" || status === "pending")
  );
}
type RegisterInput = {
  bundle: KeyBundle;
  deviceId: string;
  deviceHash: string;
  name: string;
  signPublicKey?: string;
  encryptPublicKey?: string;
  keyFingerprint?: string;
  recoveryPublicKey?: string;
  accessKeyVersion?: number;
  deviceGrant?: DeviceKeyGrant;
  sessionHash: string;
  previousSessionHash?: string;
  expiresAt: number;
  credential: Credential;
};
function registerUserRow(input: RegisterInput, now: number) {
  return {
    id: input.bundle.id,
    bundle: input.bundle,
    createdAt: now,
    recoveryPublicKey: input.recoveryPublicKey ?? null,
    accessKeyVersion: input.accessKeyVersion ?? 1,
  };
}
function registerDeviceRow(input: RegisterInput, now: number) {
  return {
    id: input.deviceId,
    userId: input.bundle.id,
    tokenHash: input.deviceHash,
    name: input.name,
    status: "approved" as const,
    createdAt: now,
    lastSeenAt: now,
    signPublicKey: input.signPublicKey ?? null,
    encryptPublicKey: input.encryptPublicKey ?? null,
    keyFingerprint: input.keyFingerprint ?? null,
    approvedAt: now,
    approvedByDeviceId: input.deviceId,
  };
}
function registerPasskeyRow(input: RegisterInput, now: number) {
  return {
    ...input.credential,
    name: input.credential.name ?? "",
    deviceType: input.credential.deviceType ?? null,
    backedUp: input.credential.backedUp ?? false,
    lastUsedAt: now,
    userId: input.bundle.id,
    createdAt: now,
  };
}
function keyUpdateSet(
  bundle: KeyBundle,
  baseVersion: number,
  options?: { recoveryPublicKey?: string; nextAccessKeyVersion?: number },
) {
  return {
    bundle,
    bundleVersion: baseVersion + 1,
    ...(options?.recoveryPublicKey ? { recoveryPublicKey: options.recoveryPublicKey } : {}),
    ...(options?.nextAccessKeyVersion !== undefined
      ? { accessKeyVersion: options.nextAccessKeyVersion }
      : {}),
  };
}
function grantUpdateConditions(
  userId: string,
  options?: { nextAccessKeyVersion?: number; grants?: DeviceKeyGrant[] },
) {
  const conditions = [];
  if (options?.nextAccessKeyVersion !== undefined)
    conditions.push(eq(users.accessKeyVersion, options.nextAccessKeyVersion - 1));
  if (!options?.grants) return conditions;
  const targetIds = JSON.stringify(options.grants.map((g) => g.targetDeviceId));
  conditions.push(
    sql`not exists (
      select 1 from json_each(${targetIds}) as entry
      where not exists (select 1 from devices d
        where d.id = entry.value and d.user_id = ${userId} and d.status = 'approved')
    )`,
  );
  if (options.nextAccessKeyVersion !== undefined)
    conditions.push(
      sql`not exists (
        select 1 from devices d
        where d.user_id = ${userId} and d.status = 'approved'
          and d.sign_public_key is not null and d.encrypt_public_key is not null
          and not exists (select 1 from json_each(${targetIds}) as entry where entry.value = d.id)
      )`,
    );
  return conditions;
}

export class D1AccountRepository extends D1AuthRepository {
  async register(input: RegisterInput) {
    const { bundle, credential } = input;
    const now = Date.now();
    const keys = bundle.vaults.flatMap((v) =>
      [...v.previous, v].map((k) => ({
        id: `${v.id}:${k.keyVersion}`,
        vaultId: v.id,
        keyVersion: k.keyVersion,
        master: k.master,
        recovery: k.recovery,
        updatedAt: now,
      })),
    ); // D1 allows at most 100 bound parameters per statement; keep the batch atomic.
    const keyInserts = [];
    for (let offset = 0; offset < keys.length; offset += 10)
      keyInserts.push(this.db.insert(vaultKeys).values(keys.slice(offset, offset + 10)));
    await this.db.batch([
      this.db.insert(users).values(registerUserRow(input, now)),
      this.db.insert(devices).values(registerDeviceRow(input, now)),
      this.db.insert(passkeys).values(registerPasskeyRow(input, now)),
      this.db.insert(sessions).values({
        id: input.sessionHash,
        userId: bundle.id,
        deviceId: input.deviceId,
        expiresAt: input.expiresAt,
        reauthAt: now,
        createdAt: now,
        credentialId: credential.id,
      }),
      this.db.insert(vaults).values(
        bundle.vaults.map((v) => ({
          id: v.id,
          userId: bundle.id,
          kind: v.kind,
          keyVersion: v.keyVersion,
          updatedAt: now,
        })),
      ),
      ...keyInserts,
      ...(input.deviceGrant
        ? [this.db.insert(deviceKeyGrants).values({ ...input.deviceGrant, userId: bundle.id })]
        : []),
      ...(input.previousSessionHash
        ? [this.db.delete(sessions).where(eq(sessions.id, input.previousSessionHash))]
        : []),
    ]);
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
  async updateKeys(
    userId: string,
    bundle: KeyBundle,
    baseVersion: number,
    options?: {
      recoveryPublicKey?: string;
      nextAccessKeyVersion?: number;
      grants?: DeviceKeyGrant[];
    },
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
  private async updateKeysWithGrants(
    userId: string,
    setValues: ReturnType<typeof keyUpdateSet>,
    whereClause: ReturnType<typeof and>,
    options: { nextAccessKeyVersion?: number; grants?: DeviceKeyGrant[] },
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
  private revokeCleanupStatements(userId: string, id: string) {
    const revokedGuard = sql`exists (select 1 from devices d where d.id = ${id} and d.user_id = ${userId} and d.status = 'revoked')`;
    return [
      this.db
        .delete(sessions)
        .where(and(eq(sessions.deviceId, id), eq(sessions.userId, userId), revokedGuard)),
      this.db
        .delete(deviceKeyGrants)
        .where(
          and(
            eq(deviceKeyGrants.targetDeviceId, id),
            eq(deviceKeyGrants.userId, userId),
            revokedGuard,
          ),
        ),
    ];
  }
  private async handleDeviceChangeMiss(userId: string, revokingApproved: boolean): Promise<false> {
    await this.assertAuthorized(userId);
    if (revokingApproved) throw new Error("LAST_APPROVED_DEVICE");
    return false;
  }
  async changeDevice(userId: string, id: string, action: "approve" | "revoke") {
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
    if (action === "revoke") cleanup.push(...this.revokeCleanupStatements(userId, id));
    const [updated] = await this.db.batch([updateStmt, ...cleanup]);
    if (updated.meta.changes === 0) return this.handleDeviceChangeMiss(userId, revokingApproved);
    return true;
  }

}
