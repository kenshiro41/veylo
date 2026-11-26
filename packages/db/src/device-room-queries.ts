import { and, eq, gt, sql } from "drizzle-orm";
import { type DrizzleD1Database } from "drizzle-orm/d1";
import { deviceIdsCondition } from "./authorization";
import { devices, sessions } from "./schema";

export function deviceRoomSession(
  db: DrizzleD1Database,
  sessionId: string,
  userId: string,
  deviceId: string,
) {
  return db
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

export async function hasPendingDevices(db: DrizzleD1Database, userId: string) {
  const row = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.userId, userId), eq(devices.status, "pending")))
    .limit(1)
    .get();
  return Boolean(row);
}

export async function revokedDeviceIds(db: DrizzleD1Database, userId: string, deviceIds: string[]) {
  if (!deviceIds.length) return [];
  const rows = await db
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
