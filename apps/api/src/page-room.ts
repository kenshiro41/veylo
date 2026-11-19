import {
  requireValue,
  type Mutation,
  type SyncEvent,
  idSchema,
  keyBundleSchema,
  mutationSchema,
  syncFingerprint,
  workspaceFingerprint,
  workspaceSchema,
} from "@veylo/shared";
import { logFailure } from "./log-failure";
import { type Env } from "./index";
import {
  type Response as WorkerResponse,
  type WebSocket,
  type WebSocketPair as WorkerWebSocketPair,
} from "@cloudflare/workers-types";
import { D1AccountRepository, D1ItemRepository } from "@veylo/db";
import { HTTPException } from "hono/http-exception";
import { z } from "zod"; // These globals exist in workerd; importing their types leaves browser/Bun globals intact.
declare const Response: typeof WorkerResponse;
declare const WebSocketPair: typeof WorkerWebSocketPair; // D1 remains the durable, idempotent encrypted history, shared by HTTP and WebSocket.
type PageVault = NonNullable<
  Awaited<ReturnType<D1AccountRepository["roomMutationVault"]>>
>["vault"];
export async function pushPage(
  env: Env,
  mutation: Mutation,
  { userId, sessionId }: Pick<Connection, "userId" | "sessionId">,
  vault: PageVault | undefined,
) {
  if (!vault || vault.deleted || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(404);
  if (mutation.item.keyVersion !== vault.keyVersion)
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  const result = await new D1ItemRepository(env.DB, sessionId).push(vault.userId, mutation, userId);
  return { vault, result };
}
export interface RoomSocket {
  send(message: string): void;
  close(code?: number, reason?: string): void;
  deserializeAttachment(): unknown;
}
export interface RoomContext {
  id: { equals(other: unknown): boolean };
  acceptWebSocket(socket: WebSocket): void;
  getWebSockets(): RoomSocket[];
}
const connectionSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  pageId: z.string(),
  workspaceId: z.string().optional(),
  humanExpiresAt: z.number(),
  cursorNotifications: z.boolean().optional(),
});
const notificationSchema = connectionSchema.extend({
  cursor: z.number().int().positive(),
  itemId: idSchema.optional(),
});
type RoomRequest = {
  url: string;
  method: string;
  headers: Pick<Headers, "get">;
  json(): Promise<unknown>;
};
type Connection = z.infer<typeof connectionSchema>;
export const scopeRoom = "scope";
export function roomName({
  userId,
  workspaceId,
  pageId,
}: Pick<Connection, "userId" | "workspaceId" | "pageId">) {
  if (pageId === scopeRoom) return workspaceId ? `workspace:${workspaceId}` : `personal:${userId}`;
  return `${workspaceId ?? userId}:${pageId}`;
}
function recipientConnection(socket: RoomSocket) {
  try {
    return connectionSchema.parse(socket.deserializeAttachment());
  } catch {
    return null;
  }
}
function assertRoomPage(connection: Connection, mutation: Mutation) {
  if (
    (connection.pageId !== scopeRoom && mutation.item.id !== connection.pageId) ||
    (connection.workspaceId && mutation.item.vaultId !== connection.workspaceId)
  )
    throw new HTTPException(403);
}
function connectionFromRequest(request: RoomRequest): Connection {
  return {
    sessionId: request.headers.get("X-Veylo-Session") ?? "",
    userId: request.headers.get("X-Veylo-User") ?? "",
    pageId: new URL(request.url).pathname.split("/").at(-1) ?? "",
    workspaceId: request.headers.get("X-Veylo-Workspace") ?? undefined,
    humanExpiresAt: Number(request.headers.get("X-Veylo-Human-Expires")),
    cursorNotifications: request.headers.get("X-Veylo-Notify") === "cursor",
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
function syncErrorStatus(error: unknown) {
  if (error instanceof HTTPException) return error.status;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400;
  return (error instanceof Error && repositoryErrorStatus.get(error.message)) || 500;
}
function syncErrorCode(error: unknown) {
  return error instanceof Error && error.message === "WORKSPACE_READ_ONLY"
    ? error.message
    : "SYNC_FAILED";
}
export class PageRoom {
  constructor(
    private ctx: RoomContext,
    private env: Env,
  ) {}
  private authorized({ sessionId, userId, workspaceId }: Connection) {
    return new D1AccountRepository(this.env.DB).approvedRoomSession(sessionId, userId, workspaceId);
  }
  private validConnection(connection: Connection) {
    return (
      (connection.pageId === scopeRoom || idSchema.safeParse(connection.pageId).success) &&
      Number.isFinite(connection.humanExpiresAt) &&
      connection.humanExpiresAt > Date.now() &&
      (!connection.workspaceId || idSchema.safeParse(connection.workspaceId).success) &&
      this.ctx.id.equals(this.env.PAGES.idFromName(roomName(connection)))
    );
  }
  async fetch(request: RoomRequest) {
    if (request.method === "POST") return this.notify(request);
    const connection = connectionFromRequest(request);
    if (!this.validConnection(connection)) return new Response(null, { status: 403 });
    if (!(await this.authorized(connection))) return new Response(null, { status: 403 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(connection);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private async notify(request: RoomRequest) {
    const parsed = notificationSchema.safeParse(await request.json());
    if (!parsed.success) return new Response(null, { status: 400 });
    const source = parsed.data;
    if (!this.validConnection(source)) return new Response(null, { status: 403 });
    const recipients = await this.authorizeBroadcast(source);
    if (!recipients) return new Response(null, { status: 403 });
    this.broadcast(source, this.hint(source.itemId ?? source.pageId, source.cursor), recipients);
    return new Response(null, { status: 204 });
  }
  private hint(pageId: string, cursor: number) {
    return { type: "sync" as const, pageId, cursor };
  }
  private async checkStatus(socket: RoomSocket, connection: Connection) {
    const { sessionId, userId, workspaceId } = connection;
    const accounts = new D1AccountRepository(this.env.DB);
    const account = await accounts.roomAccount(sessionId, userId, workspaceId);
    if (!account) {
      this.closeAccess(socket, connection);
      return;
    }
    const [list, cursor, keys] = await Promise.all([
      accounts.listWorkspaces(userId, account),
      new D1ItemRepository(this.env.DB).head(account.ownerId, workspaceId),
      syncFingerprint([account.bundleVersion, keyBundleSchema.parse(account.bundle)]),
    ]);
    const workspaces = await workspaceFingerprint(workspaceSchema.array().parse(list));
    socket.send(JSON.stringify({ type: "status", cursor, keys, workspaces }));
  }
  private closeAccess(socket: RoomSocket, connection: Connection) {
    if (connection.pageId === scopeRoom && connection.workspaceId)
      socket.close(4004, "WORKSPACE_ACCESS_CHANGED");
    else socket.close(1008, "SESSION_EXPIRED");
  }
  private async authorizeBroadcast(source: Connection, sender?: RoomSocket) {
    const sockets = this.ctx
      .getWebSockets()
      .filter((socket) => socket !== sender)
      .map((socket) => ({ socket, connection: recipientConnection(socket) }));
    if (!sockets.length) return [];
    const ids = new Set(
      sockets.flatMap(({ connection }) => (connection ? [connection.sessionId] : [])),
    );
    const sessions = new Set(
      (
        await new D1AccountRepository(this.env.DB).approvedRoomRecipients(
          source,
          [...ids],
          sender ? undefined : source.sessionId,
        )
      ).map((row) => row.id),
    );
    if (!sender && !sessions.has(null)) return null;
    return sockets.map(({ socket, connection }) => ({
      socket,
      connection,
      approved: connection !== null && sessions.has(connection.sessionId),
    }));
  }
  private broadcast(
    source: Connection,
    message: { type: "event"; event: SyncEvent } | { type: "sync"; pageId: string; cursor: number },
    recipients: NonNullable<Awaited<ReturnType<PageRoom["authorizeBroadcast"]>>>,
  ) {
    if (!recipients.length) return;
    const payload = JSON.stringify(message);
    for (const { socket, connection, approved } of recipients) {
      try {
        if (!connection) throw new Error("INVALID_CONNECTION");
        if (!(connection.humanExpiresAt > Date.now())) {
          socket.close(4003, "TURNSTILE_REQUIRED");
          continue;
        }
        if (
          connection.workspaceId !== source.workspaceId ||
          (!source.workspaceId && connection.userId !== source.userId) ||
          !approved
        ) {
          this.closeAccess(socket, connection);
          continue;
        }
        this.sendBroadcast(socket, connection, message.type, payload);
      } catch {
        logFailure("WS_BROADCAST_FAILED");
        socket.close(1011, "CONNECTION_FAILED");
      }
    }
  }
  private sendBroadcast(
    socket: RoomSocket,
    connection: Connection,
    type: "event" | "sync",
    payload: string,
  ) {
    if (type === "sync" && connection.pageId !== scopeRoom && !connection.cursorNotifications) {
      // Older clients pull on reconnect and cannot parse a cursor notification.
      socket.close(1012, "SYNC_REQUIRED");
      return;
    }
    socket.send(payload);
  }
  private async acceptMessage(
    socket: RoomSocket,
    connection: Connection,
    message: string | ArrayBuffer,
  ) {
    if (!(connection.humanExpiresAt > Date.now())) {
      socket.close(4003, "TURNSTILE_REQUIRED");
      return null;
    }
    if (typeof message !== "string" || new TextEncoder().encode(message).length > 1_100_000) {
      socket.close(1009, "MESSAGE_TOO_LARGE");
      return null;
    }
    if (
      !(await requireValue(this.env.RATE_LIMITER).limit({ key: `ws:${connection.sessionId}` }))
        .success
    ) {
      socket.close(1008, "RATE_LIMITED");
      return null;
    }
    return message;
  }
  async webSocketMessage(socket: RoomSocket, message: string | ArrayBuffer) {
    let mutationId: string | undefined;
    try {
      const connection = connectionSchema.parse(socket.deserializeAttachment());
      const accepted = await this.acceptMessage(socket, connection, message);
      if (accepted === null) return;
      if (accepted === "ping") return await this.ping(socket, connection);
      const mutation = mutationSchema.parse(JSON.parse(accepted));
      mutationId = mutation.id;
      assertRoomPage(connection, mutation);
      const result = await this.saveMutation(socket, connection, mutation);
      if (!result) return;
      this.reply(
        socket,
        result.ok
          ? { type: "ack", mutationId, event: result.event }
          : {
              type: "error",
              mutationId,
              status: 409,
              data: { item: result.item, version: result.version },
            },
      );
      if (result.ok) {
        const recipients = await this.authorizeBroadcast(connection, socket);
        const update =
          connection.pageId === scopeRoom
            ? this.hint(mutation.item.id, result.event.cursor)
            : { type: "event" as const, event: result.event };
        this.broadcast(connection, update, recipients ?? []);
      }
    } catch (error) {
      const status = syncErrorStatus(error);
      if (status === 500) logFailure("WS_SYNC_FAILED");
      this.reply(socket, {
        type: "error",
        mutationId,
        status,
        data: { error: syncErrorCode(error) },
      });
    }
  }
  private reply(socket: RoomSocket, message: object) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A sender can disconnect after persistence while authorized peers still need the hint.
      logFailure("WS_CONNECTION_FAILED");
    }
  }
  private async ping(socket: RoomSocket, connection: Connection) {
    if (connection.pageId === scopeRoom) return this.checkStatus(socket, connection);
    if (await this.authorized(connection)) socket.send("pong");
    else this.closeAccess(socket, connection);
  }
  private async saveMutation(socket: RoomSocket, connection: Connection, mutation: Mutation) {
    const access = await new D1AccountRepository(this.env.DB).roomMutationVault(
      connection.sessionId,
      connection.userId,
      mutation.item.vaultId,
    );
    if (
      access?.approved !== 1 ||
      (connection.workspaceId && (access.vault?.kind !== "workspace" || access.vault.deleted))
    ) {
      this.closeAccess(socket, connection);
      return;
    }
    if (!connection.workspaceId && access.vault?.kind === "workspace") throw new HTTPException(403);
    return (await pushPage(this.env, mutation, connection, access.vault)).result;
  }
  webSocketClose(socket: RoomSocket, code: number, reason: string) {
    socket.close(code, reason);
  }
  webSocketError(socket: RoomSocket, _error: unknown) {
    logFailure("WS_CONNECTION_FAILED");
    socket.close(1011, "CONNECTION_FAILED");
  }
}
