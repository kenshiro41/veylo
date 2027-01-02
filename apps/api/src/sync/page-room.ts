import {
  type Response as WorkerResponse,
  type WebSocketPair as WorkerWebSocketPair,
} from "@cloudflare/workers-types";
import { HTTPException } from "hono/http-exception";
import * as v from "valibot";
import { D1AccountRepository, D1ItemRepository } from "@veylo/db";
import {
  PQ_REVIEW,
  PQ_SUITE,
  WORKSPACE_GRANT_SUITE,
  type StreamRequest,
  awarenessRequestSchema,
  idSchema,
  isRecord,
  keyBundleSchema,
  mutationSchema,
  requireValue,
  streamRequestSchema,
  syncFingerprint,
  workspaceFingerprint,
  workspaceSchema,
} from "@veylo/shared";
import { type Env } from "../context";
import {
  handleDeviceRoomFetch,
  handleDeviceRoomMessage,
  isDeviceRoomRequest,
  isDeviceSocketAttachment,
} from "../devices/device-room";
import { correlationId, logFailure, logOperation } from "../observability/log-failure";
import {
  authorizeBroadcast,
  broadcast,
  broadcastAwareness,
  canDeliver,
} from "./page-room-broadcast";
import { saveMutation } from "./page-room-mutation";
import {
  type Connection,
  type RoomContext,
  type RoomRequest,
  type RoomSocket,
  assertRoomPage,
  closeAccess,
  connectionFromRequest,
  connectionSchema,
  notificationSchema,
  recipientConnection,
  roomName,
  scopeRoom,
  syncErrorCode,
  syncErrorStatus,
  workspaceNotification,
} from "./page-room-protocol";
declare const Response: typeof WorkerResponse;
declare const WebSocketPair: typeof WorkerWebSocketPair;

const MAX_MESSAGE_BYTES = 1_100_000;
const encoder = new TextEncoder();

export class PageRoom {
  constructor(
    private ctx: RoomContext,
    private env: Env,
  ) {}
  private async authorized({ sessionId, userId, workspaceId, membershipId }: Connection) {
    const accounts = new D1AccountRepository(this.env.DB);
    if (workspaceId && membershipId) {
      return (
        (await accounts.approvedRoomMembership(sessionId, userId, workspaceId)) === membershipId
      );
    }
    return accounts.approvedRoomSession(sessionId, userId, workspaceId);
  }
  private validConnection(connection: Connection) {
    return (
      (connection.pageId === scopeRoom || v.safeParse(idSchema, connection.pageId).success) &&
      Number.isFinite(connection.sessionExpiresAt) &&
      connection.sessionExpiresAt > Date.now() &&
      (!connection.workspaceId ||
        (connection.pageId === scopeRoom &&
          v.safeParse(idSchema, connection.workspaceId).success)) &&
      this.ctx.id.equals(this.env.PAGES.idFromName(roomName(connection)))
    );
  }
  async fetch(request: RoomRequest) {
    if (request.method === "POST" && request.url === "https://page.internal/erasure") {
      const userId = v.parse(idSchema, await request.json());
      for (const socket of this.ctx.getWebSockets()) {
        const connection =
          isDeviceSocketAttachment(socket.deserializeAttachment()) ?? recipientConnection(socket);
        if (connection?.userId === userId) socket.close(1008, "SESSION_EXPIRED");
      }
      return new Response(null, { status: 204 });
    }
    if (isDeviceRoomRequest(request)) return handleDeviceRoomFetch(this.ctx, this.env, request);
    if (request.method === "POST") return this.notify(request);
    const connection = connectionFromRequest(request);
    if (!this.validConnection(connection)) return new Response(null, { status: 403 });
    if (connection.workspaceId) {
      connection.membershipId = await new D1AccountRepository(this.env.DB).approvedRoomMembership(
        connection.sessionId,
        connection.userId,
        connection.workspaceId,
      );
      if (!connection.membershipId) return new Response(null, { status: 403 });
      connection.workspaceSuite = WORKSPACE_GRANT_SUITE;
    } else if (!(await this.authorized(connection))) {
      return new Response(null, { status: 403 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response(null, { status: 426 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(connection);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private async notify(request: RoomRequest) {
    const payload = await request.json();
    if (isRecord(payload) && payload.type === "workspace") {
      return this.notifyWorkspace(v.parse(workspaceNotification, payload));
    }
    const parsed = v.safeParse(notificationSchema, payload);
    if (!parsed.success) return new Response(null, { status: 400 });
    const source = parsed.output;
    if (!this.validConnection(source)) return new Response(null, { status: 403 });
    const accepted = await broadcast({ ctx: this.ctx, env: this.env }, source, source);
    return new Response(null, { status: accepted ? 204 : 403 });
  }
  private async notifyWorkspace(source: v.InferOutput<typeof workspaceNotification>) {
    if (!this.validConnection(source)) return new Response(null, { status: 403 });
    const authorization = source.memberLeft ? { ...source, workspaceId: undefined } : source;
    if (!(await this.authorized(authorization))) return new Response(null, { status: 403 });
    const recipients = this.ctx.getWebSockets().flatMap((socket) => {
      const connection = recipientConnection(socket);
      if (!connection) return [];
      if (connection.sessionExpiresAt <= Date.now()) {
        socket.close(1008, "SESSION_EXPIRED");
        return [];
      }
      return [{ socket, connection }];
    });
    if (recipients.length) {
      const updates = await Promise.all(
        recipients.map(async ({ socket, connection }) => ({
          socket,
          connection,
          status: connection.selective ? await this.readStatus(connection, true) : undefined,
        })),
      );
      // Revalidate all memberships after the asynchronous reads, immediately before dispatch.
      const ids = [...new Set(recipients.map(({ connection }) => connection.sessionId))];
      const sessions = await authorizeBroadcast(this.env, source, ids, false);
      for (const { socket, connection, status } of updates) {
        if (!canDeliver(socket, connection, source, sessions) || !connection.selective) continue;
        if (status) this.reply(socket, status);
        else closeAccess(socket, connection);
      }
    }
    return new Response(null, { status: 204 });
  }
  private async readStatus(connection: Connection, includeWorkspaces = false) {
    const { sessionId, userId, workspaceId } = connection;
    const accounts = new D1AccountRepository(this.env.DB);
    const account = await accounts.roomAccount(sessionId, userId, workspaceId);
    if (!account) return;
    const repository = new D1ItemRepository(this.env.DB);
    const [list, cursor, keys, version] = await Promise.all([
      accounts.listWorkspaces(userId, account),
      repository.head(
        account.ownerId,
        workspaceId,
        connection.selective ? "navigation" : undefined,
      ),
      syncFingerprint([account.bundleVersion, v.parse(keyBundleSchema, account.bundle)]),
      connection.subscribedPage
        ? repository.head(account.ownerId, workspaceId, { pageId: connection.subscribedPage })
        : undefined,
    ]);
    const workspaceList = v.parse(v.array(workspaceSchema), list);
    const workspaces = await workspaceFingerprint(workspaceList);
    const page = connection.subscribedPage ? { id: connection.subscribedPage, version } : undefined;
    return {
      type: "status",
      selective: connection.selective || undefined,
      cursor,
      keys,
      workspaces,
      page,
      workspaceList: includeWorkspaces ? workspaceList : undefined,
    };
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
    // Each UTF-16 code unit contributes at most three UTF-8 bytes.
    if (
      typeof message !== "string" ||
      message.length > MAX_MESSAGE_BYTES ||
      (message.length * 3 > MAX_MESSAGE_BYTES && encoder.encode(message).length > MAX_MESSAGE_BYTES)
    ) {
      socket.close(1009, "MESSAGE_TOO_LARGE");
      return null;
    }
    if (
      !(await requireValue(this.env.RATE_LIMITER).limit({ key: `ws-actor:${connection.userId}` }))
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
    if (status === 401) return socket.close(1008, "SESSION_EXPIRED");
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
      const connection = recipientConnection(socket);
      if (!connection) return;
      const accepted = await this.acceptMessage(socket, connection, message);
      if (accepted === null) return;
      if (accepted === "ping") return await this.ping(socket, connection);
      let payload: unknown = JSON.parse(accepted);
      if (isRecord(payload) && payload.type === "read") {
        const read = v.parse(streamRequestSchema, payload);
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
      if (isRecord(payload) && payload.type === "awareness") {
        await broadcastAwareness(
          { ctx: this.ctx, env: this.env },
          socket,
          connection,
          v.parse(awarenessRequestSchema, payload),
        );
        return;
      }
      if (PQ_REVIEW) {
        if (!isRecord(payload) || payload.suite !== PQ_SUITE) {
          socket.close(1008, "CLIENT_UPDATE_REQUIRED");
          return;
        }
        payload = payload.mutation;
      }
      const mutation = v.parse(mutationSchema, payload);
      mutationId = mutation.id;
      assertRoomPage(connection, mutation);
      if (connection.workspaceId && !(await this.authorized(connection))) {
        closeAccess(socket, connection);
        return;
      }
      const result = await saveMutation(this.env, socket, connection, mutation);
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
    await broadcast(
      { ctx: this.ctx, env: this.env },
      connection,
      { event, cursor: event.cursor, previous },
      socket,
    );
  }
  private async readStream(socket: RoomSocket, connection: Connection, read: StreamRequest) {
    if (connection.pageId !== scopeRoom || !connection.selective) throw new HTTPException(403);
    if (read.pageId === null && !(await this.authorized(connection))) {
      closeAccess(socket, connection);
      return;
    }
    // Subscribe before the snapshot so a concurrent body-only update cannot fall into a gap.
    const current = v.parse(connectionSchema, socket.deserializeAttachment());
    if (read.selection !== undefined && read.selection >= (current.selection ?? 0)) {
      socket.serializeAttachment({
        ...current,
        selection: read.selection,
        subscribedPage: read.pageId,
      });
    }
    const history =
      read.pageId === null
        ? { events: [], cursor: read.cursor, more: false }
        : await new D1ItemRepository(
            this.env.DB,
            connection.sessionId,
            connection.membershipId,
          ).pullStream(connection.userId, read.cursor, connection.workspaceId, read.pageId);
    if (connection.workspaceId && read.pageId !== null && !(await this.authorized(connection))) {
      closeAccess(socket, connection);
      return;
    }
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
    if (connection.pageId === scopeRoom) {
      const status = await this.readStatus(connection);
      if (status && (await this.authorized(connection))) this.reply(socket, status);
      else closeAccess(socket, connection);
      return;
    }
    if (await this.authorized(connection)) socket.send("pong");
    else closeAccess(socket, connection);
  }

  webSocketClose(socket: RoomSocket, code: number, reason: string) {
    socket.close(code, reason);
  }
  webSocketError(socket: RoomSocket, _error: unknown) {
    logFailure("WS_CONNECTION_FAILED", { appOrigin: this.env.APP_ORIGIN });
    socket.close(1011, "CONNECTION_FAILED");
  }
}
