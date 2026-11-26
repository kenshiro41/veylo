import { type WebSocket } from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { type Mutation, eventSchema, idSchema } from "@veylo/shared";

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

export function closeAccess(socket: RoomSocket, connection: Connection) {
  if (connection.pageId === scopeRoom && connection.workspaceId)
    socket.close(4004, "WORKSPACE_ACCESS_CHANGED");
  else socket.close(1008, "SESSION_EXPIRED");
}
