import {
  type Response as WorkerResponse,
  type WebSocket,
  type WebSocketPair as WorkerWebSocketPair,
} from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import { z } from "zod"; // These globals exist in workerd; importing their types leaves browser/Bun globals intact.
import { D1AccountRepository, D1ItemRepository } from "@veylo/db";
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
  eventSchema,
  navigationEvent,
  streamRequestSchema,
  type StreamRequest,
  isRecord,
} from "@veylo/shared";
import {
  handleDeviceRoomFetch,
  handleDeviceRoomMessage,
  isDeviceRoomRequest,
  isDeviceSocketAttachment,
} from "./device-room";
import { type Env } from "./index";
import { correlationId, logFailure, logOperation } from "./log-failure";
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
  serializeAttachment(connection: unknown): void;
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
  sessionExpiresAt: z.number(),
  cursorNotifications: z.boolean().optional(),
  selective: z.boolean().optional(),
  subscribedPage: idSchema.nullable().optional(),
  selection: z.number().int().positive().optional(),
});
const notificationSchema = connectionSchema.extend({
  cursor: z.number().int().positive(),
  itemId: idSchema.optional(),
  event: eventSchema.optional(),
  previous: z.number().int().nonnegative().optional(),
});
const workspaceNotification = connectionSchema.extend({ type: z.literal("workspace") });
export type RoomRequest = {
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
      Number.isFinite(connection.sessionExpiresAt) &&
      connection.sessionExpiresAt > Date.now() &&
      (!connection.workspaceId || idSchema.safeParse(connection.workspaceId).success) &&
      this.ctx.id.equals(this.env.PAGES.idFromName(roomName(connection)))
    );
  }
  async fetch(request: RoomRequest) {
    if (isDeviceRoomRequest(request)) return handleDeviceRoomFetch(this.ctx, this.env, request);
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
    const payload = await request.json();
    if (isRecord(payload) && payload.type === "workspace")
      return this.notifyWorkspace(workspaceNotification.parse(payload));
    const parsed = notificationSchema.safeParse(payload);
    if (!parsed.success) return new Response(null, { status: 400 });
    const source = parsed.data;
    if (!this.validConnection(source)) return new Response(null, { status: 403 });
    const accepted = await this.broadcast(source, source);
    return new Response(null, { status: accepted ? 204 : 403 });
  }
  private async notifyWorkspace(source: Connection) {
    if (!this.validConnection(source)) return new Response(null, { status: 403 });
    if (!(await this.authorized(source))) return new Response(null, { status: 403 });
    for (const socket of this.ctx.getWebSockets()) {
      const connection = recipientConnection(socket);
      if (!connection?.selective) continue;
      if (connection.sessionExpiresAt <= Date.now()) {
        socket.close(1008, "SESSION_EXPIRED");
        continue;
      }
      await this.checkStatus(socket, connection, true);
    }
    return new Response(null, { status: 204 });
  }
  private hint(pageId: string, cursor: number) {
    return { type: "sync" as const, pageId, cursor };
  }
  private async checkStatus(socket: RoomSocket, connection: Connection, includeWorkspaces = false) {
    const { sessionId, userId, workspaceId } = connection;
    const accounts = new D1AccountRepository(this.env.DB);
    const account = await accounts.roomAccount(sessionId, userId, workspaceId);
    if (!account) {
      this.closeAccess(socket, connection);
      return;
    }
    const repository = new D1ItemRepository(this.env.DB);
    const [list, cursor, keys, version] = await Promise.all([
      accounts.listWorkspaces(userId, account),
      repository.head(
        account.ownerId,
        workspaceId,
        connection.selective ? "navigation" : undefined,
      ),
      syncFingerprint([account.bundleVersion, keyBundleSchema.parse(account.bundle)]),
      connection.subscribedPage
        ? repository.head(account.ownerId, workspaceId, { pageId: connection.subscribedPage })
        : undefined,
    ]);
    const workspaceList = workspaceSchema.array().parse(list);
    const workspaces = await workspaceFingerprint(workspaceList);
    const page = connection.subscribedPage ? { id: connection.subscribedPage, version } : undefined;
    if (includeWorkspaces && !(await this.authorized(connection))) {
      this.closeAccess(socket, connection);
      return;
    }
    this.reply(socket, {
      type: "status",
      selective: connection.selective || undefined,
      cursor,
      keys,
      workspaces,
      page,
      workspaceList: includeWorkspaces ? workspaceList : undefined,
    });
  }
  private closeAccess(socket: RoomSocket, connection: Connection) {
    if (connection.pageId === scopeRoom && connection.workspaceId)
      socket.close(4004, "WORKSPACE_ACCESS_CHANGED");
    else socket.close(1008, "SESSION_EXPIRED");
  }
  private async authorizeBroadcast(source: Connection, ids: string[], fromHttp: boolean) {
    return new Set(
      (
        await new D1AccountRepository(this.env.DB).approvedRoomRecipients(
          source,
          ids,
          fromHttp ? source.sessionId : undefined,
        )
      ).map((row) => row.id),
    );
  }
  private async broadcast(
    source: Connection,
    update: { event?: SyncEvent; itemId?: string; cursor: number; previous?: number },
    sender?: RoomSocket,
  ) {
    const delivery = this.deliveries(source, update);
    const recipients = this.ctx.getWebSockets().flatMap((socket) => {
      const connection = recipientConnection(socket);
      if (socket === sender || !connection) return [];
      return delivery(connection) ? [{ socket, connection }] : [];
    });
    if (!recipients.length) return true;
    const ids = [...new Set(recipients.map(({ connection }) => connection.sessionId))];
    const sessions = await this.authorizeBroadcast(source, ids, !sender);
    if (!sender && !sessions.has(null)) return false;
    const payloads = new Map<object, string>();
    for (const { socket, connection } of recipients) {
      try {
        if (!this.canDeliver(socket, connection, source, sessions)) continue;
        const current = recipientConnection(socket);
        const message = current && delivery(current);
        if (!message) continue;
        const payload = payloads.get(message) ?? JSON.stringify(message);
        payloads.set(message, payload);
        this.sendBroadcast(socket, connection, message.type, payload);
      } catch {
        logFailure("WS_BROADCAST_FAILED", { appOrigin: this.env.APP_ORIGIN });
        socket.close(1011, "CONNECTION_FAILED");
      }
    }
    return true;
  }
  private canDeliver(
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
      this.closeAccess(socket, connection);
      return false;
    }
    return true;
  }
  private deliveries(
    source: Connection,
    {
      event,
      itemId,
      cursor,
      previous,
    }: { event?: SyncEvent; itemId?: string; cursor: number; previous?: number },
  ) {
    const pageId = event?.item.id ?? itemId ?? source.pageId;
    const hint = this.hint(pageId, cursor);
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
  private sendBroadcast(socket: RoomSocket, connection: Connection, type: string, payload: string) {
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
    if (!(connection.sessionExpiresAt > Date.now())) {
      socket.close(1008, "SESSION_EXPIRED");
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
  private logSocketSave(ok: boolean, correlation: string, startedAt: number) {
    logOperation("ws_push", ok ? null : "SYNC_CONFLICT", {
      appOrigin: this.env.APP_ORIGIN,
      correlationId: correlation,
      status: ok ? 200 : 409,
      durationMs: Date.now() - startedAt,
      d1Writes: ok ? 1 : 0,
    });
  }
  private handleSocketError(
    socket: RoomSocket,
    error: unknown,
    meta: { mutationId?: string; readId?: string; correlation: string; startedAt: number },
  ) {
    const status = syncErrorStatus(error);
    const operation = meta.readId ? ("ws_read" as const) : ("ws_push" as const);
    const context = {
      operation,
      appOrigin: this.env.APP_ORIGIN,
      correlationId: meta.correlation,
      status,
      durationMs: Date.now() - meta.startedAt,
    };
    const code = syncErrorCode(error);
    if (status === 500) logFailure("WS_SYNC_FAILED", context);
    else logOperation(operation, code, context);
    this.reply(socket, {
      type: "error",
      mutationId: meta.mutationId,
      readId: meta.readId,
      status,
      data: { error: code },
    });
  }
  async webSocketMessage(socket: RoomSocket, message: string | ArrayBuffer) {
    const deviceConnection = isDeviceSocketAttachment(socket.deserializeAttachment());
    if (deviceConnection) {
      await handleDeviceRoomMessage(this.env, socket, deviceConnection, message);
      return;
    }
    let mutationId: string | undefined;
    let readId: string | undefined;
    const startedAt = Date.now();
    const correlation = correlationId();
    try {
      const parsed = connectionSchema.safeParse(socket.deserializeAttachment());
      if (!parsed.success) {
        socket.close(1012, "SYNC_REQUIRED");
        return;
      }
      const connection = parsed.data;
      const accepted = await this.acceptMessage(socket, connection, message);
      if (accepted === null) return;
      if (accepted === "ping") return await this.ping(socket, connection);
      const payload: unknown = JSON.parse(accepted);
      if (isRecord(payload) && payload.type === "read") {
        const read = streamRequestSchema.parse(payload);
        readId = read.id;
        await this.readStream(socket, connection, read);
        logOperation("ws_read", null, {
          appOrigin: this.env.APP_ORIGIN,
          correlationId: correlation,
          status: 200,
          durationMs: Date.now() - startedAt,
          d1Writes: 0,
        });
        return;
      }
      const mutation = mutationSchema.parse(payload);
      mutationId = mutation.id;
      assertRoomPage(connection, mutation);
      const result = await this.saveMutation(socket, connection, mutation);
      if (!result) return;
      await this.deliverMutation(socket, connection, mutationId, result);
      this.logSocketSave(result.ok, correlation, startedAt);
    } catch (error) {
      this.handleSocketError(socket, error, { mutationId, readId, correlation, startedAt });
    }
  }
  private async deliverMutation(
    socket: RoomSocket,
    connection: Connection,
    mutationId: string,
    result: Awaited<ReturnType<D1ItemRepository["push"]>>,
  ) {
    if (!result.ok) {
      this.reply(socket, {
        type: "error",
        mutationId,
        status: 409,
        data: { item: result.item, version: result.version },
      });
      return;
    }
    const { event, navigationPrevious } = result;
    const previous = navigationPrevious ?? undefined;
    this.reply(
      socket,
      connection.selective
        ? { type: "saved", mutationId, version: event.version, cursor: event.cursor, previous }
        : { type: "ack", mutationId, event },
    );
    await this.broadcast(connection, { event, cursor: event.cursor, previous }, socket);
  }
  private async readStream(socket: RoomSocket, connection: Connection, read: StreamRequest) {
    if (connection.pageId !== scopeRoom || !connection.selective) throw new HTTPException(403);
    const current = connectionSchema.parse(socket.deserializeAttachment());
    if (read.selection !== undefined && read.selection >= (current.selection ?? 0))
      socket.serializeAttachment({
        ...current,
        selection: read.selection,
        subscribedPage: read.pageId,
      });
    const history =
      read.pageId === null
        ? { events: [], cursor: read.cursor, more: false }
        : await new D1ItemRepository(this.env.DB, connection.sessionId).pullStream(
            connection.userId,
            read.cursor,
            connection.workspaceId,
            read.pageId,
          );
    this.reply(socket, { type: "history", id: read.id, history });
  }
  private reply(socket: RoomSocket, message: object) {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A sender can disconnect after persistence while authorized peers still need the hint.
      logFailure("WS_CONNECTION_FAILED", { appOrigin: this.env.APP_ORIGIN });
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
    logFailure("WS_CONNECTION_FAILED", { appOrigin: this.env.APP_ORIGIN });
    socket.close(1011, "CONNECTION_FAILED");
  }
}
