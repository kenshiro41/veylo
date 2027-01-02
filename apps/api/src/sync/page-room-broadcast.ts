import { HTTPException } from "hono/http-exception";
import { D1AccountRepository } from "@veylo/db";
import { type AwarenessRequest, type SyncEvent, navigationEvent } from "@veylo/shared";
import { type Env } from "../context";
import { logFailure } from "../observability/log-failure";
import {
  type Connection,
  type RoomContext,
  type RoomSocket,
  closeAccess,
  recipientConnection,
  scopeRoom,
} from "./page-room-protocol";

function syncHint(pageId: string, cursor: number) {
  return { type: "sync" as const, pageId, cursor };
}

export async function authorizeBroadcast(
  env: Env,
  source: Connection,
  ids: string[],
  fromHttp: boolean,
) {
  return new Map(
    (
      await new D1AccountRepository(env.DB).approvedRoomRecipients(
        source,
        ids,
        fromHttp ? source.sessionId : undefined,
      )
    ).map((row) => [row.id, row.membershipId] as const),
  );
}

export function canDeliver(
  socket: RoomSocket,
  connection: Connection,
  source: Connection,
  sessions: ReadonlyMap<string | null, string | null | undefined>,
) {
  if (!(connection.sessionExpiresAt > Date.now())) {
    socket.close(1008, "SESSION_EXPIRED");
    return false;
  }
  if (
    connection.workspaceId !== source.workspaceId ||
    (!source.workspaceId && connection.userId !== source.userId) ||
    (connection.workspaceId && sessions.get(connection.sessionId) !== connection.membershipId) ||
    !sessions.has(connection.sessionId)
  ) {
    closeAccess(socket, connection);
    return false;
  }
  return true;
}
function deliveries(
  source: Connection,
  {
    event,
    itemId,
    cursor,
    previous,
  }: { event?: SyncEvent; itemId?: string; cursor: number; previous?: number },
) {
  const pageId = event?.item.id ?? itemId ?? source.pageId;
  const hint = syncHint(pageId, cursor);
  const legacy = source.pageId === scopeRoom || !event ? hint : { type: "event", event };
  const body = event && { type: "update", event, previous };
  const navigation =
    event && previous !== undefined
      ? { type: "update", event: navigationEvent(event), previous }
      : undefined;
  return (connection: Connection) => {
    if (!connection.selective || !event) return legacy;
    return connection.subscribedPage === pageId ? body : navigation;
  };
}
function sendBroadcast(socket: RoomSocket, connection: Connection, type: string, payload: string) {
  if (type === "sync" && connection.pageId !== scopeRoom && !connection.cursorNotifications) {
    // Older clients pull on reconnect and cannot parse a cursor notification.
    socket.close(1012, "SYNC_REQUIRED");
    return;
  }
  socket.send(payload);
}

export async function broadcastAwareness(
  { ctx, env }: { ctx: RoomContext; env: Env },
  sender: RoomSocket,
  source: Connection,
  message: AwarenessRequest,
) {
  if (source.pageId !== scopeRoom || !source.selective || !source.workspaceId) {
    throw new HTTPException(403);
  }
  const recipients = ctx.getWebSockets().flatMap((socket) => {
    if (socket === sender) return [];
    const connection = recipientConnection(socket);
    if (!connection) return [];
    if (!connection.selective || connection.subscribedPage !== message.pageId) return [];
    return [{ socket, connection }];
  });
  const ids = [
    ...new Set([source.sessionId, ...recipients.map(({ connection }) => connection.sessionId)]),
  ];
  const sessions = await authorizeBroadcast(env, source, ids, false);
  if (!canDeliver(sender, source, source, sessions)) return;
  if (!recipients.length) return;
  const payload = JSON.stringify({
    type: "awareness",
    pageId: message.pageId,
    senderId: source.userId,
    keyVersion: message.keyVersion,
    envelope: message.envelope,
  });
  for (const { socket, connection } of recipients) {
    try {
      if (!canDeliver(socket, connection, source, sessions)) continue;
      const current = recipientConnection(socket);
      if (!current || current.subscribedPage !== message.pageId) continue;
      socket.send(payload);
    } catch {
      logFailure("WS_BROADCAST_FAILED", { appOrigin: env.APP_ORIGIN });
      socket.close(1011, "CONNECTION_FAILED");
    }
  }
}

export async function broadcast(
  { ctx, env }: { ctx: RoomContext; env: Env },
  source: Connection,
  update: { event?: SyncEvent; itemId?: string; cursor: number; previous?: number },
  sender?: RoomSocket,
) {
  const delivery = deliveries(source, update);
  const recipients = ctx.getWebSockets().flatMap((socket) => {
    const connection = recipientConnection(socket);
    if (socket === sender || !connection) return [];
    return delivery(connection) ? [{ socket, connection }] : [];
  });
  if (!recipients.length) return true;
  const ids = [...new Set(recipients.map(({ connection }) => connection.sessionId))];
  const sessions = await authorizeBroadcast(env, source, ids, !sender);
  if (!sender && !sessions.has(null)) return false;
  const payloads = new Map<object, string>();
  for (const { socket, connection } of recipients) {
    try {
      if (!canDeliver(socket, connection, source, sessions)) continue;
      const current = recipientConnection(socket);
      const message = current && delivery(current);
      if (!message) continue;
      const payload = payloads.get(message) ?? JSON.stringify(message);
      payloads.set(message, payload);
      sendBroadcast(socket, connection, message.type, payload);
    } catch {
      logFailure("WS_BROADCAST_FAILED", { appOrigin: env.APP_ORIGIN });
      socket.close(1011, "CONNECTION_FAILED");
    }
  }
  return true;
}
