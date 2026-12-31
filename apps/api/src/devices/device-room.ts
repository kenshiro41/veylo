import {
  type Response as WorkerResponse,
  type WebSocketPair as WorkerWebSocketPair,
} from "@cloudflare/workers-types";
import * as v from "valibot";
import { D1AccountRepository } from "@veylo/db";
import { type DeviceSocketMessage, idSchema, requireValue } from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
import { type Env } from "../index";
import { logFailure, type ObservabilityLogContext } from "../observability/log-failure";
import { postRoomNotification } from "../room-bridge";
import { type RoomContext, type RoomRequest, type RoomSocket } from "../sync/page-room-protocol";

declare const Response: typeof WorkerResponse;
declare const WebSocketPair: typeof WorkerWebSocketPair;

export const deviceRoomPath = "/devices";
export const deviceRoomName = (userId: string) => `devices:${userId}`;

const MAX_DEVICE_MESSAGE_LENGTH = 64;
const DEVICE_NOTIFY_BACKOFF_FACTOR = 3;

const deviceRoleSchema = v.picklist(["approved", "pending"]);

const deviceConnectionSchema = checkedObject({
  channel: v.literal("devices"),
  sessionId: v.pipe(v.string(), v.minLength(1)),
  userId: idSchema,
  deviceId: idSchema,
  role: deviceRoleSchema,
  sessionExpiresAt: v.pipe(v.number(), v.finite()),
});

export type DeviceConnection = v.InferOutput<typeof deviceConnectionSchema>;

const deviceRoomNotificationSchema = checkedObject({
  userId: idSchema,
  event: v.picklist(["pending", "approved", "rejected", "revoked", "recovered"]),
  targetDeviceId: v.optional(idSchema),
  revokeOtherDevices: v.optional(v.boolean()),
});

type DeviceRoomNotification = v.InferOutput<typeof deviceRoomNotificationSchema>;

export function isDeviceRoomRequest(request: { url: string }): boolean {
  return new URL(request.url).pathname === deviceRoomPath;
}

export function isDeviceSocketAttachment(value: unknown): DeviceConnection | null {
  const parsed = v.safeParse(deviceConnectionSchema, value);
  return parsed.success ? parsed.output : null;
}

function parseConnectionHeader(request: RoomRequest): DeviceConnection | null {
  const parsed = v.safeParse(deviceConnectionSchema, {
    channel: "devices",
    sessionId: request.headers.get("X-Veylo-Session") ?? "",
    userId: request.headers.get("X-Veylo-User") ?? "",
    deviceId: request.headers.get("X-Veylo-Device") ?? "",
    role: request.headers.get("X-Veylo-Device-Role") ?? "",
    sessionExpiresAt: Number(request.headers.get("X-Veylo-Session-Expires")),
  });
  return parsed.success ? parsed.output : null;
}

function closeDeviceSocket(socket: Pick<RoomSocket, "close">, code: number, reason: string) {
  try {
    socket.close(code, reason);
  } catch {
    // Ignore errors while tearing down an already broken WebSocket.
  }
}

function sendDeviceMessage(
  socket: Pick<RoomSocket, "send" | "close">,
  message: DeviceSocketMessage | string,
  appOrigin?: string,
) {
  try {
    socket.send(typeof message === "string" ? message : JSON.stringify(message));
  } catch {
    logFailure("WS_CONNECTION_FAILED", { appOrigin });
    closeDeviceSocket(socket, 1011, "CONNECTION_FAILED");
  }
}

function activeDeviceSockets(ctx: RoomContext) {
  const now = Date.now();
  const approved: { socket: RoomSocket; connection: DeviceConnection }[] = [];
  const pending: { socket: RoomSocket; connection: DeviceConnection }[] = [];
  for (const socket of ctx.getWebSockets()) {
    const connection = isDeviceSocketAttachment(socket.deserializeAttachment());
    if (!connection || connection.sessionExpiresAt <= now) {
      closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
      continue;
    }
    if (connection.role === "approved") approved.push({ socket, connection });
    else pending.push({ socket, connection });
  }
  return { approved, pending };
}

function pendingOutcomeForNotification(
  notification: DeviceRoomNotification,
  deviceId: string,
): "approved" | "rejected" | "revoked" | null {
  if (notification.event === "recovered") {
    if (notification.targetDeviceId === deviceId) return "approved";
    return notification.revokeOtherDevices ? "revoked" : null;
  }
  if (
    notification.targetDeviceId === deviceId &&
    (notification.event === "approved" ||
      notification.event === "rejected" ||
      notification.event === "revoked")
  ) {
    return notification.event;
  }
  return null;
}

const revokedStatus = JSON.stringify({
  type: "status",
  role: "approved",
  status: "revoked",
} satisfies DeviceSocketMessage);
const approvalMessages = {
  approved: JSON.stringify({ type: "approval", status: "approved" } satisfies DeviceSocketMessage),
  rejected: JSON.stringify({ type: "approval", status: "rejected" } satisfies DeviceSocketMessage),
  revoked: JSON.stringify({ type: "approval", status: "revoked" } satisfies DeviceSocketMessage),
};

function closeRevokedApprovedSocket(socket: RoomSocket, appOrigin?: string) {
  sendDeviceMessage(socket, revokedStatus, appOrigin);
  closeDeviceSocket(socket, 1008, "DEVICE_REVOKED");
}

async function closeUnauthorizedApprovedSockets(
  repo: D1AccountRepository,
  userId: string,
  sockets: { socket: RoomSocket; connection: DeviceConnection }[],
  appOrigin?: string,
) {
  if (!sockets.length) return;
  const deviceIds = [...new Set(sockets.map(({ connection }) => connection.deviceId))];
  const revoked = new Set(await repo.revokedDeviceIds(userId, deviceIds));
  for (const { socket, connection } of sockets) {
    if (revoked.has(connection.deviceId)) closeRevokedApprovedSocket(socket, appOrigin);
    else closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
  }
}

async function notifyApprovedSockets(
  env: Env,
  userId: string,
  sockets: { socket: RoomSocket; connection: DeviceConnection }[],
) {
  if (!sockets.length) return;
  const repo = new D1AccountRepository(env.DB);
  const ids = [...new Set(sockets.map(({ connection }) => connection.sessionId))];
  const hasPending = await repo.hasPendingDevices(userId);
  const payload = JSON.stringify({ type: "devices", hasPending } satisfies DeviceSocketMessage);
  // Keep the recipient check adjacent to dispatch, before any revocation lookup.
  const authorizedRows = await repo.approvedSessions(userId, ids);
  const authorized = new Set(authorizedRows.map((row) => row.id));
  for (const { socket, connection } of sockets) {
    if (authorized.has(connection.sessionId)) {
      sendDeviceMessage(socket, payload, env.APP_ORIGIN);
    }
  }
  const unauthorized = sockets.filter(({ connection }) => !authorized.has(connection.sessionId));
  await closeUnauthorizedApprovedSockets(repo, userId, unauthorized, env.APP_ORIGIN);
}

async function notifyPendingSockets(
  env: Env,
  notification: DeviceRoomNotification,
  sockets: { socket: RoomSocket; connection: DeviceConnection }[],
) {
  const repo = new D1AccountRepository(env.DB);
  await Promise.all(
    sockets.map(async ({ socket, connection }) => {
      const outcome = pendingOutcomeForNotification(notification, connection.deviceId);
      if (!outcome) return;
      if (outcome === "approved") {
        const row = await repo.deviceRoomSession(
          connection.sessionId,
          connection.userId,
          connection.deviceId,
        );
        if (row?.status !== "approved") {
          closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
          return;
        }
      }
      sendDeviceMessage(socket, approvalMessages[outcome], env.APP_ORIGIN);
      if (outcome === "approved") closeDeviceSocket(socket, 1000, "APPROVED");
      else closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
    }),
  );
}

async function handleDeviceRoomNotify(ctx: RoomContext, env: Env, request: RoomRequest) {
  const parsed = v.safeParse(deviceRoomNotificationSchema, await request.json());
  if (!parsed.success) return new Response(null, { status: 400 });
  const notification = parsed.output;
  if (!ctx.id.equals(env.PAGES.idFromName(deviceRoomName(notification.userId)))) {
    return new Response(null, { status: 403 });
  }
  const { approved, pending } = activeDeviceSockets(ctx);
  try {
    await notifyPendingSockets(env, notification, pending);
    await notifyApprovedSockets(env, notification.userId, approved);
  } catch {
    logFailure("DEVICE_NOTIFICATION_FAILED", { appOrigin: env.APP_ORIGIN });
    return new Response(null, { status: 500 });
  }
  return new Response(null, { status: 204 });
}

function acceptDeviceSocket(
  ctx: RoomContext,
  env: Env,
  connection: DeviceConnection,
  sessionRow: { status: "pending" | "approved" | "revoked" | "rejected"; hasPending: number },
) {
  const pair = new WebSocketPair();
  ctx.acceptWebSocket(pair[1]);
  pair[1].serializeAttachment(connection);
  if (connection.role === "approved") {
    sendDeviceMessage(
      pair[1],
      { type: "status", role: "approved", hasPending: Boolean(sessionRow.hasPending) },
      env.APP_ORIGIN,
    );
  } else if (sessionRow.status === "approved") {
    sendDeviceMessage(pair[1], approvalMessages.approved, env.APP_ORIGIN);
    closeDeviceSocket(pair[1], 1000, "APPROVED");
  } else {
    sendDeviceMessage(
      pair[1],
      { type: "status", role: "pending", status: "pending" },
      env.APP_ORIGIN,
    );
  }
  return new Response(null, { status: 101, webSocket: pair[0] });
}

function validUpgradeConnection(ctx: RoomContext, env: Env, connection: DeviceConnection | null) {
  return Boolean(
    connection &&
    connection.sessionExpiresAt > Date.now() &&
    ctx.id.equals(env.PAGES.idFromName(deviceRoomName(connection.userId))),
  );
}

function canUpgradeWithRole(
  connection: DeviceConnection,
  row: { status: "pending" | "approved" | "revoked" | "rejected" } | undefined,
) {
  if (!row || row.status === "revoked" || row.status === "rejected") return false;
  return connection.role !== "approved" || row.status === "approved";
}

export async function handleDeviceRoomFetch(ctx: RoomContext, env: Env, request: RoomRequest) {
  if (request.method === "POST") return handleDeviceRoomNotify(ctx, env, request);
  const connection = parseConnectionHeader(request);
  if (!connection || !validUpgradeConnection(ctx, env, connection)) {
    return new Response(null, { status: 403 });
  }
  const row = await new D1AccountRepository(env.DB).deviceRoomSession(
    connection.sessionId,
    connection.userId,
    connection.deviceId,
  );
  if (!row || !canUpgradeWithRole(connection, row)) return new Response(null, { status: 403 });
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response(null, { status: 426 });
  }
  return acceptDeviceSocket(ctx, env, connection, row);
}

async function handlePendingMissingSession(
  repo: D1AccountRepository,
  socket: RoomSocket,
  connection: DeviceConnection,
  appOrigin: string,
) {
  const device = await repo.deviceById(connection.userId, connection.deviceId);
  if (device && (device.status === "rejected" || device.status === "revoked")) {
    sendDeviceMessage(socket, approvalMessages[device.status], appOrigin);
  }
  closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
}

async function handleApprovedMissingSession(
  repo: D1AccountRepository,
  socket: RoomSocket,
  connection: DeviceConnection,
  appOrigin: string,
) {
  const device = await repo.deviceById(connection.userId, connection.deviceId);
  if (device?.status === "revoked") closeRevokedApprovedSocket(socket, appOrigin);
  else closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
}

async function handlePingStatus(env: Env, socket: RoomSocket, connection: DeviceConnection) {
  const repo = new D1AccountRepository(env.DB);
  const row = await repo.deviceRoomSession(
    connection.sessionId,
    connection.userId,
    connection.deviceId,
  );
  if (!row) {
    if (connection.role === "pending") {
      return handlePendingMissingSession(repo, socket, connection, env.APP_ORIGIN);
    }
    return handleApprovedMissingSession(repo, socket, connection, env.APP_ORIGIN);
  }
  if (connection.role === "approved") {
    if (row.status === "revoked") {
      closeRevokedApprovedSocket(socket, env.APP_ORIGIN);
    } else if (row.status !== "approved") {
      closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
    } else {
      sendDeviceMessage(
        socket,
        { type: "status", role: "approved", hasPending: Boolean(row.hasPending) },
        env.APP_ORIGIN,
      );
    }
    return;
  }
  if (row.status === "approved") {
    sendDeviceMessage(socket, approvalMessages.approved, env.APP_ORIGIN);
    closeDeviceSocket(socket, 1000, "APPROVED");
    return;
  }
  if (row.status !== "pending") {
    sendDeviceMessage(socket, approvalMessages[row.status], env.APP_ORIGIN);
    closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
    return;
  }
  sendDeviceMessage(socket, { type: "status", role: "pending", status: "pending" }, env.APP_ORIGIN);
}

export async function handleDeviceRoomMessage(
  env: Env,
  socket: RoomSocket,
  connection: DeviceConnection,
  message: string | ArrayBuffer,
) {
  if (!(connection.sessionExpiresAt > Date.now())) {
    closeDeviceSocket(socket, 1008, "SESSION_EXPIRED");
    return;
  }
  if (typeof message !== "string" || message.length > MAX_DEVICE_MESSAGE_LENGTH) {
    closeDeviceSocket(socket, 1008, "INVALID_MESSAGE");
    return;
  }
  if (
    !(await requireValue(env.RATE_LIMITER).limit({ key: `ws-device:${connection.sessionId}` }))
      .success
  ) {
    closeDeviceSocket(socket, 1008, "RATE_LIMITED");
    return;
  }
  if (message !== "ping") {
    closeDeviceSocket(socket, 1008, "INVALID_MESSAGE");
    return;
  }
  await handlePingStatus(env, socket, connection);
}

const DEVICE_NOTIFY_MAX_ATTEMPTS = 3;
const DEVICE_NOTIFY_BASE_DELAY_MS = 150;

type NotifyDeviceRoomOptions = {
  maxAttempts?: number;
  delay?: (ms: number) => Promise<void>;
};

type NotifyAttemptOutcome = "ok" | "abort" | "retry" | "fail";

function defaultNotifyDelay(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function sendDeviceRoomNotifyAttempt(
  env: Env,
  notification: DeviceRoomNotification,
): Promise<NotifyAttemptOutcome> {
  try {
    const response = await postRoomNotification(env.PAGES, {
      room: deviceRoomName(notification.userId),
      path: deviceRoomPath,
      body: notification,
    });
    if (response.ok) return "ok";
    if (response.status === 403) return "abort";
    if (response.status >= 500 || response.status === 429) return "retry";
    return "fail";
  } catch {
    return "retry";
  }
}

export async function notifyDeviceRoom(
  env: Env,
  notification: DeviceRoomNotification,
  context: ObservabilityLogContext = {},
  options: NotifyDeviceRoomOptions = {},
): Promise<boolean> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEVICE_NOTIFY_MAX_ATTEMPTS);
  const wait = options.delay ?? defaultNotifyDelay;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const outcome = await sendDeviceRoomNotifyAttempt(env, notification);
    if (outcome === "ok") return true;
    if (outcome === "abort") return false;
    if (outcome === "fail" || attempt === maxAttempts) {
      logFailure("DEVICE_NOTIFICATION_FAILED", context);
      return false;
    }
    await wait(DEVICE_NOTIFY_BASE_DELAY_MS * DEVICE_NOTIFY_BACKOFF_FACTOR ** (attempt - 1));
  }
  return false;
}
