import { and, eq, ne, sql, type SQL } from "drizzle-orm";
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

export function revokeOtherDevicesStatements(
  db: RepositoryDb,
  params: { userId: string; deviceId: string; guard: SQL },
) {
  const { userId, deviceId, guard } = params;
  return [
    db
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
    db
      .delete(sessions)
      .where(and(eq(sessions.userId, userId), ne(sessions.deviceId, deviceId), guard)),
    db
      .delete(deviceKeyGrants)
      .where(
        and(
          eq(deviceKeyGrants.userId, userId),
          ne(deviceKeyGrants.targetDeviceId, deviceId),
          guard,
        ),
      ),
    db
      .delete(workspaceKeyGrants)
      .where(
        and(
          eq(workspaceKeyGrants.targetUserId, userId),
          ne(workspaceKeyGrants.targetDeviceId, deviceId),
          guard,
        ),
      ),
  ] as const;
}
