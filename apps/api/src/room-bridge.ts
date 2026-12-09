import { type Request as WorkerRequest } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import { type Ctx, currentSession, type Session } from "./context";
import { logOperation } from "./observability/log-failure";

declare const Request: typeof WorkerRequest;

const ROOM_INTERNAL_ORIGIN = "https://page.internal";

export type RoomSocketTarget = {
  room: string;
  path: string;
  headers?: Record<string, string>;
};

export type RoomNamespace<Id = unknown> = {
  idFromName(name: string): Id;
  get(id: Id): {
    fetch(request: WorkerRequest): Promise<Pick<Response, "ok" | "status">>;
  };
};

export async function upgradeRoomSocket(
  c: Ctx,
  resolveTarget: (session: Session) => Promise<RoomSocketTarget> | RoomSocketTarget,
) {
  if (c.req.header("Origin") !== c.env.APP_ORIGIN) {
    throw new HTTPException(403, { message: "ORIGIN_REJECTED" });
  }
  if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
    return c.json({ error: "WEBSOCKET_REQUIRED" }, 426);
  }
  const session = currentSession(c);
  const target = await resolveTarget(session);
  const headers = new Headers(target.headers);
  headers.set("Upgrade", "websocket");
  headers.set("X-Veylo-Session", session.id);
  headers.set("X-Veylo-User", session.userId);
  headers.set("X-Veylo-Session-Expires", String(session.expiresAt));
  const response = await c.env.PAGES.get(c.env.PAGES.idFromName(target.room)).fetch(
    new Request(`${ROOM_INTERNAL_ORIGIN}${target.path}`, { headers }),
  ); // Binding responses have immutable headers; Hono's security middleware adds headers.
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

export function postRoomNotification<Id>(
  rooms: RoomNamespace<Id>,
  target: { room: string; path: string; body: unknown },
) {
  return rooms.get(rooms.idFromName(target.room)).fetch(
    new Request(`${ROOM_INTERNAL_ORIGIN}${target.path}`, {
      method: "POST",
      body: JSON.stringify(target.body),
    }),
  );
}

export async function notifyRoomBestEffort<Id>(
  rooms: RoomNamespace<Id>,
  options: {
    room: string;
    path: string;
    body: unknown;
    ignoreStatuses?: readonly number[];
    onFailure: () => void;
  },
) {
  try {
    const response = await postRoomNotification(rooms, options);
    if (!response.ok && !options.ignoreStatuses?.includes(response.status)) options.onFailure();
  } catch {
    options.onFailure();
  }
}
