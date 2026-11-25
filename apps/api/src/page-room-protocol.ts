import {
  requireValue,
  type Mutation,
  type SyncEvent,
  idSchema,
  eventSchema,
  navigationEvent,
} from "@veylo/shared";
import { type WebSocket } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { type Env } from "./index";

export interface RoomSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  deserializeAttachment(): unknown;
  serializeAttachment(connection: unknown): void;
}
export interface RoomContext {
  id: { equals(other: unknown): boolean };
  acceptWebSocket(socket: WebSocket): void;
  getWebSockets(): RoomSocket[];
}
export const connectionSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  pageId: z.string(),
  workspaceId: z.string().optional(),
  sessionExpiresAt: z.number(),
  cursorNotifications: z.boolean().optional(),
  selective: z.boolean().optional(),
  subscribedPage: idSchema.nullable().optional(),
  selection: z.number().int().positive().optional(),
});
export const notificationSchema = connectionSchema.extend({
  cursor: z.number().int().positive(),
  itemId: idSchema.optional(),
  event: eventSchema.optional(),
  previous: z.number().int().nonnegative().optional(),
});
export const workspaceNotification = connectionSchema.extend({ type: z.literal("workspace") });
export type RoomRequest = {
  url: string;
  method: string;
  headers: Pick<Headers, "get">;
  json(): Promise<unknown>;
};
export type Connection = z.infer<typeof connectionSchema>;
export const scopeRoom = "scope";
export function roomName({
  userId,
  workspaceId,
  pageId,
}: Pick<Connection, "userId" | "workspaceId" | "pageId">) {
  if (pageId === scopeRoom) return workspaceId ? `workspace:${workspaceId}` : `personal:${userId}`;
  return `${workspaceId ?? userId}:${pageId}`;
}
export function recipientConnection(socket: RoomSocket) {
  try {
    return connectionSchema.parse(socket.deserializeAttachment());
  } catch {
    return null;
  }
}
export function assertRoomPage(connection: Connection, mutation: Mutation) {
  if (
    (connection.pageId !== scopeRoom && mutation.item.id !== connection.pageId) ||
    (connection.workspaceId && mutation.item.vaultId !== connection.workspaceId)
  )
    throw new HTTPException(403);
}
export function connectionFromRequest(request: RoomRequest): Connection {
  return {
    sessionId: request.headers.get("X-Veylo-Session") ?? "",
    userId: request.headers.get("X-Veylo-User") ?? "",
    pageId: new URL(request.url).pathname.split("/").at(-1) ?? "",
    workspaceId: request.headers.get("X-Veylo-Workspace") ?? undefined,
    sessionExpiresAt: Number(request.headers.get("X-Veylo-Session-Expires")),
    cursorNotifications: request.headers.get("X-Veylo-Notify") === "cursor",
    selective: request.headers.get("X-Veylo-Notify") === "selective",
  };
}
const repositoryErrorStatus = new Map([
  ["SESSION_EXPIRED", 401],
  ["ITEM_NOT_FOUND", 404],
  ["WORKSPACE_READ_ONLY", 403],
  ["KEY_REFRESH_REQUIRED", 422],
  ["MUTATION_REUSE", 409],
  ["SYNC_ROLLBACK", 409],
]);
export function syncErrorStatus(error: unknown) {
  if (error instanceof HTTPException) return error.status;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400;
  return (error instanceof Error && repositoryErrorStatus.get(error.message)) || 500;
}
export function syncErrorCode(error: unknown) {
  return error instanceof Error && error.message === "WORKSPACE_READ_ONLY"
    ? error.message
    : "SYNC_FAILED";
}
function roomHint(pageId: string, cursor: number) {
  return { type: "sync" as const, pageId, cursor };
}

export function roomDeliveries(
  source: Connection,
  {
    event,
    itemId,
    cursor,
    previous,
  }: { event?: SyncEvent; itemId?: string; cursor: number; previous?: number },
) {
  const pageId = event?.item.id ?? itemId ?? source.pageId;
  const hint = roomHint(pageId, cursor);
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

export async function acceptRoomMessage(
  env: Env,
  socket: RoomSocket,
  connection: Connection,
  message: string | ArrayBuffer,
) {
  if (!(connection.sessionExpiresAt > Date.now())) {
    socket.close(1008, "SESSION_EXPIRED");
    return null;
  }
  if (typeof message !== "string" || new TextEncoder().encode(message).length > 1_100_000) {
    socket.close(1009, "MESSAGE_TOO_LARGE");
    return null;
  }
  if (
    !(await requireValue(env.RATE_LIMITER).limit({ key: `ws:${connection.sessionId}` }))
      .success
  ) {
    socket.close(1008, "RATE_LIMITED");
    return null;
  }
  return message;
}
