import { D1AccountRepository } from "@veylo/db";
import { type SyncEvent, navigationEvent } from "@veylo/shared";
import { type Env } from "../index";
import { type Connection, type RoomSocket, closeAccess, scopeRoom } from "./page-room-protocol";

function syncHint(pageId: string, cursor: number) {
  return { type: "sync" as const, pageId, cursor };
}

export async function authorizeBroadcast(
  env: Env,
  source: Connection,
  ids: string[],
  fromHttp: boolean,
) {
  return new Set(
    (
      await new D1AccountRepository(env.DB).approvedRoomRecipients(
        source,
        ids,
        fromHttp ? source.sessionId : undefined,
      )
    ).map((row) => row.id),
  );
}

export function canDeliver(
  socket: RoomSocket,
  connection: Connection,
  source: Connection,
  sessions: Set<string | null>,
) {
  if (!(connection.sessionExpiresAt > Date.now())) {
    socket.close(1008, "SESSION_EXPIRED");
    return false;
  }
  if (
    connection.workspaceId !== source.workspaceId ||
    (!source.workspaceId && connection.userId !== source.userId) ||
    !sessions.has(connection.sessionId)
  ) {
    closeAccess(socket, connection);
    return false;
  }
  return true;
}
export function deliveries(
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
export function sendBroadcast(
  socket: RoomSocket,
  connection: Connection,
  type: string,
  payload: string,
) {
  if (type === "sync" && connection.pageId !== scopeRoom && !connection.cursorNotifications) {
    // Older clients pull on reconnect and cannot parse a cursor notification.
    socket.close(1012, "SYNC_REQUIRED");
    return;
  }
  socket.send(payload);
}
