import { type WebSocket } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { type Mutation, WORKSPACE_GRANT_SUITE, eventSchema, idSchema } from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";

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
export const connectionSchema = checkedObject({
  sessionId: v.string(),
  userId: v.string(),
  pageId: v.string(),
  workspaceId: v.optional(v.string()),
  membershipId: v.optional(idSchema),
  workspaceSuite: v.optional(v.string()),
  sessionExpiresAt: v.pipe(v.number(), v.finite()),
  cursorNotifications: v.optional(v.boolean()),
  selective: v.optional(v.boolean()),
  subscribedPage: v.optional(v.nullable(idSchema)),
  selection: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});
export const notificationSchema = checkedObject({
  ...connectionSchema.pipe[1].entries,
  cursor: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  itemId: v.optional(idSchema),
  event: v.optional(eventSchema),
  previous: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
});
export const workspaceNotification = checkedObject({
  ...connectionSchema.pipe[1].entries,
  type: v.literal("workspace"),
  memberLeft: v.optional(v.boolean()),
});
export type RoomRequest = {
  url: string;
  method: string;
  headers: Pick<Headers, "get">;
  json(): Promise<unknown>;
};
export type Connection = v.InferOutput<typeof connectionSchema>;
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
    const connection = v.parse(connectionSchema, socket.deserializeAttachment());
    if (
      connection.workspaceId &&
      (connection.pageId !== scopeRoom ||
        !connection.membershipId ||
        connection.workspaceSuite !== WORKSPACE_GRANT_SUITE)
    ) {
      socket.close(1012, "SYNC_REQUIRED");
      return null;
    }
    return connection;
  } catch {
    socket.close(1012, "SYNC_REQUIRED");
    return null;
  }
}
export function assertRoomPage(connection: Connection, mutation: Mutation) {
  if (
    (connection.pageId !== scopeRoom && mutation.item.id !== connection.pageId) ||
    (connection.workspaceId && mutation.item.vaultId !== connection.workspaceId)
  ) {
    throw new HTTPException(403);
  }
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
  ["WRITE_BUDGET_EXCEEDED", 429],
  ["SESSION_EXPIRED", 401],
  ["ITEM_NOT_FOUND", 404],
  ["WORKSPACE_READ_ONLY", 403],
  ["KEY_REFRESH_REQUIRED", 422],
  ["MUTATION_REUSE", 409],
  ["SYNC_ROLLBACK", 409],
]);
export function syncErrorStatus(error: unknown) {
  if (error instanceof HTTPException) return error.status;
  if (error instanceof v.ValiError || error instanceof SyntaxError) return 400;
  return (error instanceof Error && repositoryErrorStatus.get(error.message)) || 500;
}
export function syncErrorCode(error: unknown) {
  return error instanceof Error &&
    (error.message === "WORKSPACE_READ_ONLY" || error.message === "WRITE_BUDGET_EXCEEDED")
    ? error.message
    : "SYNC_FAILED";
}

export function closeAccess(socket: RoomSocket, connection: Connection) {
  if (connection.pageId === scopeRoom && connection.workspaceId) {
    socket.close(4004, "WORKSPACE_ACCESS_CHANGED");
  } else {
    socket.close(1008, "SESSION_EXPIRED");
  }
}
