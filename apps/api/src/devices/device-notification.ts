import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import { type Ctx, currentSession } from "../context";
import { logOperation } from "../observability/log-failure";
import { deviceRoomName, deviceRoomPath } from "./device-room";

declare const Request: typeof WorkerRequest;

export function deviceNotificationContext(c: Ctx) {
  return {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
  };
}

export async function connectDeviceNotifications(c: Ctx) {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN)
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket")
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  const session = currentSession(c);
  const role = c.get("approved") ? "approved" : "pending";
  const response = await c.env.PAGES.get(
    c.env.PAGES.idFromName(deviceRoomName(session.userId)),
  ).fetch(
    new Request(`https://page.internal${deviceRoomPath}`, {
      headers: {
        Upgrade: "websocket",
        "X-Veylo-Session": session.id,
        "X-Veylo-User": session.userId,
        "X-Veylo-Device": session.deviceId,
        "X-Veylo-Device-Role": role,
        "X-Veylo-Session-Expires": String(session.expiresAt),
      },
    }),
  );
  logOperation("ws_connect", null, {
    appOrigin: c.env.APP_ORIGIN,
    correlationId: c.get("correlationId"),
    status: response.status,
    durationMs: Date.now() - c.get("startedAt"),
    reconnect: c.req.query("reconnect") === "1",
  });
  const init = {
    status: response.status,
    headers: response.headers,
    webSocket: response.webSocket,
  };
  return new Response(response.body, init);
}
