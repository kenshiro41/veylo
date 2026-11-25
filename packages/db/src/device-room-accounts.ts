import { and, eq, gt, sql } from "drizzle-orm";
import { deviceIdsCondition } from "./authorization";
import { devices, sessions } from "./schema";
import { D1VaultRepository } from "./vaults";

export class D1DeviceRoomRepository extends D1VaultRepository {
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
