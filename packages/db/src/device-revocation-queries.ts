import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { type drizzle } from "drizzle-orm/d1";
import { deviceKeyGrants, devices, sessions, workspaceKeyGrants } from "./schema";

type RepositoryDb = ReturnType<typeof drizzle>;

export function revokeDeviceCleanupStatements(db: RepositoryDb, userId: string, deviceId: string) {
  const revokedGuard = sql`exists (select 1 from devices d where d.id = ${deviceId} and d.user_id = ${userId} and d.status = 'revoked')`;
  return [
    db
      .delete(sessions)
      .where(and(eq(sessions.deviceId, deviceId), eq(sessions.userId, userId), revokedGuard)),
    db
      .delete(deviceKeyGrants)
      .where(
        and(
          eq(deviceKeyGrants.targetDeviceId, deviceId),
          eq(deviceKeyGrants.userId, userId),
          revokedGuard,
        ),
      ),
    db
      .delete(workspaceKeyGrants)
      .where(
        and(
          eq(workspaceKeyGrants.targetDeviceId, deviceId),
          eq(workspaceKeyGrants.targetUserId, userId),
          revokedGuard,
        ),
      ),
  ] as const;
}

export function revokeOtherDevicesStatements(db: RepositoryDb, userId: string, deviceId: string) {
  const revoked = sql`select id from devices where user_id = ${userId} and status = 'revoked'`;
  return [
    db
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
    db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), inArray(sessions.deviceId, sql`(${revoked})`))),
    db
      .delete(deviceKeyGrants)
      .where(
        and(
          eq(deviceKeyGrants.userId, userId),
          inArray(deviceKeyGrants.targetDeviceId, sql`(${revoked})`),
        ),
      ),
    db
      .delete(workspaceKeyGrants)
      .where(
        and(
          eq(workspaceKeyGrants.targetUserId, userId),
          inArray(workspaceKeyGrants.targetDeviceId, sql`(${revoked})`),
        ),
      ),
  ] as const;
}
