import { and, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import { type drizzle } from "drizzle-orm/d1";
import { deviceKeyGrants, devices, sessions, workspaceKeyGrants, workspaces } from "./schema";

type RepositoryDb = ReturnType<typeof drizzle>;

function revokeWorkspaceGrants(db: RepositoryDb, userId: string, revokedTarget: SQL) {
  const affected = and(eq(workspaceKeyGrants.targetUserId, userId), revokedTarget);
  // Grants describe the current generation only. Fence writes before deleting that evidence.
  const workspaceIds = db
    .select({ id: workspaceKeyGrants.workspaceId })
    .from(workspaceKeyGrants)
    .where(affected);
  return [
    db
      .update(workspaces)
      .set({ rotationPending: true })
      .where(inArray(workspaces.id, workspaceIds)),
    db.delete(workspaceKeyGrants).where(affected),
  ] as const;
}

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
    ...revokeWorkspaceGrants(
      db,
      userId,
      sql`${workspaceKeyGrants.targetDeviceId} = ${deviceId} and ${revokedGuard}`,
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
    ...revokeWorkspaceGrants(
      db,
      userId,
      inArray(workspaceKeyGrants.targetDeviceId, sql`(${revoked})`),
    ),
  ] as const;
}
