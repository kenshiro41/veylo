import { type Ctx } from "../context";
import { upgradeRoomSocket } from "../room-bridge";
import { deviceRoomName, deviceRoomPath } from "./device-room";

export function deviceNotificationContext(c: Ctx) {
  return {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
  };
}

export function connectDeviceNotifications(c: Ctx) {
  return upgradeRoomSocket(c, (session) => ({
    room: deviceRoomName(session.userId),
    path: deviceRoomPath,
    headers: {
      "X-Veylo-Device": session.deviceId,
      "X-Veylo-Device-Role": c.get("approved") ? "approved" : "pending",
    },
  }));
}
