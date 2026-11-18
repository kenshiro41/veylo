import {
  requireValue,
  type Mutation,
  type SyncEvent,
  eventSchema,
  idSchema,
  mutationSchema,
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
export async function pushPage(env: Env, userId: string, mutation: Mutation, sessionId: string) {
  const accounts = new D1AccountRepository(env.DB);
  const vault = await accounts.vault(userId, mutation.item.vaultId);
  if (!vault || vault.deleted || !["notes", "workspace"].includes(vault.kind))
    throw new HTTPException(404);
  if (mutation.item.keyVersion !== vault.keyVersion)
    throw new HTTPException(422, { message: "KEY_REFRESH_REQUIRED" });
  return new D1ItemRepository(env.DB, sessionId).push(vault.userId, mutation, userId);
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
});
type RoomRequest = {
  url: string;
  method: string;
  headers: Pick<Headers, "get">;
  json(): Promise<unknown>;
};
interface Connection {
  sessionId: string;
  userId: string;
  pageId: string;
  workspaceId?: string;
  humanExpiresAt: number;
}
function connectionFromRequest(request: RoomRequest): Connection {
  return {
    sessionId: request.headers.get("X-Veylo-Session") ?? "",
    userId: request.headers.get("X-Veylo-User") ?? "",
    pageId: new URL(request.url).pathname.split("/").at(-1) ?? "",
    workspaceId: request.headers.get("X-Veylo-Workspace") ?? undefined,
    humanExpiresAt: Number(request.headers.get("X-Veylo-Human-Expires")),
  };
}
function syncErrorStatus(error: unknown) {
  if (error instanceof Error && error.message === "SESSION_EXPIRED") return 401;
  if (error instanceof HTTPException) return error.status;
  if (error instanceof Error && error.message === "KEY_REFRESH_REQUIRED") return 422;
  if (error instanceof z.ZodError || error instanceof SyntaxError) return 400;
  if (error instanceof Error && ["MUTATION_REUSE", "SYNC_ROLLBACK"].includes(error.message))
    return 409;
  return 500;
}
export class PageRoom {
  constructor(
    private ctx: RoomContext,
    private env: Env,
  ) {}
  private async authorized(connection: Connection) {
    const accounts = new D1AccountRepository(this.env.DB);
    const row = await accounts.session(connection.sessionId);
    if (row?.session.userId !== connection.userId || row.device.status !== "approved") return false;
    if (!connection.workspaceId) return true;
    const vault = await accounts.vault(connection.userId, connection.workspaceId);
    return vault?.kind === "workspace" && !vault.deleted;
  }
  private async validConnection(connection: Connection) {
    if (
      !idSchema.safeParse(connection.pageId).success ||
      !Number.isFinite(connection.humanExpiresAt) ||
      connection.humanExpiresAt <= Date.now() ||
      (connection.workspaceId && !idSchema.safeParse(connection.workspaceId).success) ||
      !this.ctx.id.equals(
        this.env.PAGES.idFromName(
          `${connection.workspaceId ?? connection.userId}:${connection.pageId}`,
        ),
      ) ||
      !(await this.authorized(connection))
    )
      return false;
    return true;
  }
  async fetch(request: RoomRequest) {
    const connection = connectionFromRequest(request);
    if (!(await this.validConnection(connection))) return new Response(null, { status: 403 });
    if (request.method === "POST") {
      const event = eventSchema.parse(await request.json());
      if (
        event.item.id !== connection.pageId ||
        (connection.workspaceId && event.item.vaultId !== connection.workspaceId)
      )
        return new Response(null, { status: 400 });
      await this.broadcast(connection, event);
      return new Response(null, { status: 204 });
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response(null, { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(connection);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  private async broadcast(source: Connection, event: SyncEvent) {
    // One query per broadcast keeps fan-out within D1's Free-plan query limit.
    const sessions = new Set(
      (
        await (source.workspaceId
          ? new D1AccountRepository(this.env.DB).approvedWorkspaceSessions(source.workspaceId)
          : new D1AccountRepository(this.env.DB).approvedSessions(source.userId))
      ).map((row) => row.id),
    );
    const message = JSON.stringify({ type: "event", event });
    for (const socket of this.ctx.getWebSockets()) {
      try {
        const connection = connectionSchema.parse(socket.deserializeAttachment());
        if (!(connection.humanExpiresAt > Date.now())) {
          socket.close(4003, "TURNSTILE_REQUIRED");
          continue;
        }
        if (
          connection.workspaceId !== source.workspaceId ||
          (!source.workspaceId && connection.userId !== source.userId) ||
          !sessions.has(connection.sessionId)
        ) {
          socket.close(1008, "SESSION_EXPIRED");
          continue;
        }
        socket.send(message);
      } catch {
        logFailure("WS_BROADCAST_FAILED");
        socket.close(1011, "CONNECTION_FAILED");
      }
    }
  }
  private async authorizeMutation(connection: Connection, mutation: Mutation) {
    if (mutation.item.id !== connection.pageId) throw new HTTPException(403);
    const vault = await new D1AccountRepository(this.env.DB).vault(
      connection.userId,
      mutation.item.vaultId,
    );
    if (
      (connection.workspaceId && mutation.item.vaultId !== connection.workspaceId) ||
      (!connection.workspaceId && vault?.kind === "workspace")
    )
      throw new HTTPException(403);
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
    if (!(await this.authorized(connection))) {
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
  async webSocketMessage(socket: RoomSocket, message: string | ArrayBuffer) {
    let mutationId: string | undefined;
    try {
      const connection = connectionSchema.parse(socket.deserializeAttachment());
      const accepted = await this.acceptMessage(socket, connection, message);
      if (accepted === null) return;
      if (accepted === "ping") {
        socket.send("pong");
        return;
      }
      const mutation = mutationSchema.parse(JSON.parse(accepted));
      mutationId = mutation.id;
      await this.authorizeMutation(connection, mutation);
      const result = await pushPage(this.env, connection.userId, mutation, connection.sessionId);
      socket.send(
        JSON.stringify(
          result.ok
            ? { type: "ack", mutationId, event: result.event }
            : {
                type: "error",
                mutationId,
                status: 409,
                data: { item: result.item, version: result.version },
              },
        ),
      );
      if (result.ok) await this.broadcast(connection, result.event);
    } catch (error) {
      const status = syncErrorStatus(error);
      if (status === 500) logFailure("WS_SYNC_FAILED");
      socket.send(
        JSON.stringify({ type: "error", mutationId, status, data: { error: "SYNC_FAILED" } }),
      );
    }
  }
  webSocketClose(socket: RoomSocket, code: number, reason: string) {
    socket.close(code, reason);
  }
  webSocketError(socket: RoomSocket, _error: unknown) {
    logFailure("WS_CONNECTION_FAILED");
    socket.close(1011, "CONNECTION_FAILED");
  }
}
