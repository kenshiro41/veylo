import * as v from "valibot";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { deviceSocketMessageSchema } from "../../../../packages/shared/src/index";
import { workerEnv, unavailable } from "../../../../tests/fixtures/cloudflare";
import legacy from "../../../../tests/fixtures/legacy-backup.json";
import { type Env } from "../index";

const userId = legacy.bundle.id;
const approvedDeviceId = crypto.randomUUID();
const pendingDeviceId = crypto.randomUUID();

const deviceRoomSession = vi.fn();
const approvedSessions = vi.fn();
const hasPendingDevices = vi.fn();
const deviceById = vi.fn();
const revokedDeviceIds = vi.fn();

vi.mock("@veylo/db", () => ({
  D1AccountRepository: class {
    deviceRoomSession = deviceRoomSession;
    approvedSessions = approvedSessions;
    hasPendingDevices = hasPendingDevices;
    deviceById = deviceById;
    revokedDeviceIds = revokedDeviceIds;
  },
  D1ItemRepository: vi.fn(),
}));

const { notifyDeviceRoom } = await import("./device-room");
const { PageRoom } = await import("../sync/page-room");

function makeSocket(
  role: "approved" | "pending",
  sessionId = `${role}-session`,
  deviceId = role === "approved" ? approvedDeviceId : pendingDeviceId,
  sessionExpiresAt = Date.now() + 60_000,
) {
  let attachment: unknown = {
    channel: "devices",
    sessionId,
    userId,
    deviceId,
    role,
    sessionExpiresAt,
  };
  return {
    send: vi.fn<(message: string) => void>(),
    close: vi.fn(),
    deserializeAttachment: () => attachment,
    serializeAttachment: vi.fn((value: unknown) => {
      attachment = value;
    }),
  };
}

function parseDeviceMsg(raw: string) {
  return v.parse(deviceSocketMessageSchema, JSON.parse(raw));
}

let rateLimit: ReturnType<typeof vi.fn<() => Promise<{ success: boolean }>>>;
let env: Env;

beforeEach(() => {
  deviceRoomSession.mockReset().mockResolvedValue({ status: "approved", hasPending: 0 });
  approvedSessions.mockReset();
  hasPendingDevices.mockReset();
  deviceById.mockReset();
  revokedDeviceIds.mockReset().mockResolvedValue([]);
  rateLimit = vi.fn(async () => ({ success: true }));
  env = workerEnv({
    PAGES: { get: unavailable, idFromName: (name: string) => name },
    RATE_LIMITER: { limit: rateLimit },
  });
});

function createRoom(sockets: ReturnType<typeof makeSocket>[] = []) {
  return new PageRoom(
    {
      id: { equals: (name: string) => name === `devices:${userId}` },
      getWebSockets: () => sockets,
      acceptWebSocket: unavailable,
    },
    env,
  );
}

it("enforces connection validation, role boundaries, and Upgrade header on GET /devices", async () => {
  const room = createRoom();
  const baseHeaders = {
    Upgrade: "websocket",
    "X-Veylo-Session": "s1",
    "X-Veylo-User": userId,
    "X-Veylo-Device": approvedDeviceId,
    "X-Veylo-Device-Role": "approved",
    "X-Veylo-Session-Expires": String(Date.now() + 60_000),
  };

  // Expired session rejected
  expect(
    (
      await room.fetch({
        url: "https://page.internal/devices",
        method: "GET",
        headers: new Headers({ ...baseHeaders, "X-Veylo-Session-Expires": "0" }),
        json: async () => ({}),
      })
    ).status,
  ).toBe(403);

  // Room ID mismatch rejected
  const wrongRoom = new PageRoom(
    {
      id: { equals: () => false },
      getWebSockets: () => [],
      acceptWebSocket: unavailable,
    },
    env,
  );
  expect(
    (
      await wrongRoom.fetch({
        url: "https://page.internal/devices",
        method: "GET",
        headers: new Headers(baseHeaders),
        json: async () => ({}),
      })
    ).status,
  ).toBe(403);

  // Pending device claiming approved role rejected
  deviceRoomSession.mockResolvedValueOnce({ status: "pending", hasPending: 1 });
  expect(
    (
      await room.fetch({
        url: "https://page.internal/devices",
        method: "GET",
        headers: new Headers(baseHeaders),
        json: async () => ({}),
      })
    ).status,
  ).toBe(403);

  // Revoked/missing session rejected
  deviceRoomSession.mockResolvedValueOnce({ status: "revoked", hasPending: 0 });
  expect(
    (
      await room.fetch({
        url: "https://page.internal/devices",
        method: "GET",
        headers: new Headers({ ...baseHeaders, "X-Veylo-Device-Role": "pending" }),
        json: async () => ({}),
      })
    ).status,
  ).toBe(403);

  // Non-websocket upgrade rejected with 426
  deviceRoomSession.mockResolvedValueOnce({ status: "approved", hasPending: 0 });
  expect(
    (
      await room.fetch({
        url: "https://page.internal/devices",
        method: "GET",
        headers: new Headers({ ...baseHeaders, Upgrade: "http" }),
        json: async () => ({}),
      })
    ).status,
  ).toBe(426);
});

it("delivers pending hints only to sessions still authorized after the pending read", async () => {
  const old = makeSocket("approved", "old");
  const replacement = makeSocket("approved", "replacement");
  const other = makeSocket("approved", "other", crypto.randomUUID());
  const room = createRoom([old, replacement, other]);
  let current = "old";
  approvedSessions.mockImplementation(async () => [{ id: current }, { id: "other" }]);
  hasPendingDevices.mockImplementationOnce(async () => {
    await Promise.resolve();
    current = "replacement";
    return true;
  });
  const response = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "pending", targetDeviceId: pendingDeviceId }),
  });
  expect(response.status).toBe(204);
  expect(old.send).not.toHaveBeenCalled();
  expect(old.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  for (const socket of [replacement, other]) {
    expect(parseDeviceMsg(socket.send.mock.calls[0][0])).toStrictEqual({
      type: "devices",
      hasPending: true,
    });
    expect(socket.close).not.toHaveBeenCalled();
  }
});

it("delivers authorized hints even if classifying an invalid session fails", async () => {
  const valid = makeSocket("approved", "valid");
  const invalid = makeSocket("approved", "invalid");
  hasPendingDevices.mockResolvedValueOnce(false);
  approvedSessions.mockResolvedValueOnce([{ id: "valid" }]);
  revokedDeviceIds.mockRejectedValueOnce(new Error("D1_BUSY"));
  const response = await createRoom([valid, invalid]).fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "rejected", targetDeviceId: pendingDeviceId }),
  });
  expect(response.status).toBe(500);
  expect(invalid.send).not.toHaveBeenCalled();
  expect(parseDeviceMsg(valid.send.mock.calls[0][0])).toStrictEqual({
    type: "devices",
    hasPending: false,
  });
});

it("broadcasts pending notifications only to authorized approved sockets and outcomes only to matching pending sockets", async () => {
  const approved1 = makeSocket("approved", "app-1");
  const revokedApproved = makeSocket("approved", "app-revoked");
  const pendingTarget = makeSocket("pending", "pend-1", pendingDeviceId);
  const pendingOther = makeSocket("pending", "pend-2", crypto.randomUUID());
  const expired = makeSocket("approved", "expired-1", approvedDeviceId, Date.now() - 10);

  const room = createRoom([approved1, revokedApproved, pendingTarget, pendingOther, expired]);

  approvedSessions.mockResolvedValueOnce([{ id: "app-1" }]);
  hasPendingDevices.mockResolvedValueOnce(true);

  const pendingRes = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "pending", targetDeviceId: pendingDeviceId }),
  });
  expect(pendingRes.status).toBe(204);
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(revokedApproved.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(approved1.send).toHaveBeenCalledTimes(1);
  expect(parseDeviceMsg(approved1.send.mock.calls[0][0])).toStrictEqual({
    type: "devices",
    hasPending: true,
  });
  // Pending sockets never receive the "devices" list hint.
  expect(pendingTarget.send).not.toHaveBeenCalled();
  expect(pendingOther.send).not.toHaveBeenCalled();

  // Now approve pendingTarget
  approved1.send.mockClear();
  approvedSessions.mockResolvedValueOnce([{ id: "app-1" }]);
  hasPendingDevices.mockResolvedValueOnce(false);
  const approveRes = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "approved", targetDeviceId: pendingDeviceId }),
  });
  expect(approveRes.status).toBe(204);
  expect(parseDeviceMsg(approved1.send.mock.calls[0][0])).toStrictEqual({
    type: "devices",
    hasPending: false,
  });
  expect(parseDeviceMsg(pendingTarget.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(pendingTarget.close).toHaveBeenCalledWith(1000, "APPROVED");
  expect(pendingOther.send).not.toHaveBeenCalled();

  // Recovery with revokeOtherDevices revokes non-target pending sockets and approves target
  pendingTarget.send.mockClear();
  pendingTarget.close.mockClear();
  approvedSessions.mockResolvedValueOnce([]);
  hasPendingDevices.mockResolvedValueOnce(false);
  await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({
      userId,
      event: "recovered",
      targetDeviceId: pendingDeviceId,
      revokeOtherDevices: true,
    }),
  });
  expect(parseDeviceMsg(pendingOther.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "revoked",
  });
  expect(pendingOther.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});

it("checks each pending session on the same device before sending approval", async () => {
  const active = makeSocket("pending", "active");
  const expired = makeSocket("pending", "expired");
  const sessions = new Map([["active", { status: "approved" }]]);
  deviceRoomSession.mockImplementation(async (id: string) => sessions.get(id));
  const response = await createRoom([active, expired]).fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "approved", targetDeviceId: pendingDeviceId }),
  });
  expect(response.status).toBe(204);
  expect(parseDeviceMsg(active.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(expired.send).not.toHaveBeenCalled();
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});

it("continues broadcasting when expired, pending, and unauthorized sockets throw on close", async () => {
  const expired = makeSocket("approved", "expired", approvedDeviceId, Date.now() - 10);
  const pendingBroken = makeSocket("pending", "pending-broken");
  const pendingHealthy = makeSocket("pending", "pending-healthy");
  const revokedId = crypto.randomUUID();
  const revoked = makeSocket("approved", "revoked", revokedId);
  const signedOut = makeSocket("approved", "signed-out");
  const approvedHealthy = makeSocket("approved", "healthy");
  for (const socket of [expired, pendingBroken, revoked, signedOut]) {
    socket.close.mockImplementation(() => {
      throw new Error("Broken socket");
    });
  }
  approvedSessions.mockResolvedValueOnce([{ id: "healthy" }]);
  revokedDeviceIds.mockResolvedValueOnce([revokedId]);
  hasPendingDevices.mockResolvedValueOnce(false);
  const room = createRoom([
    expired,
    pendingBroken,
    pendingHealthy,
    revoked,
    signedOut,
    approvedHealthy,
  ]);
  const response = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "approved", targetDeviceId: pendingDeviceId }),
  });
  expect(response.status).toBe(204);
  expect(expired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(pendingBroken.close).toHaveBeenCalledWith(1000, "APPROVED");
  expect(revoked.close).toHaveBeenCalledWith(1008, "DEVICE_REVOKED");
  expect(signedOut.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
  expect(parseDeviceMsg(pendingHealthy.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(pendingHealthy.close).toHaveBeenCalledWith(1000, "APPROVED");
  expect(parseDeviceMsg(approvedHealthy.send.mock.calls[0][0])).toStrictEqual({
    type: "devices",
    hasPending: false,
  });
});

it("handles ping status checks, rejection/approval transitions, rate limiting, and invalid messages", async () => {
  const approved = makeSocket("approved", "app-1");
  const pending = makeSocket("pending", "pend-1", pendingDeviceId);
  const room = createRoom([approved, pending]);

  // Approved ping returns current hasPending
  deviceRoomSession.mockResolvedValueOnce({ status: "approved", hasPending: 1 });
  await room.webSocketMessage(approved, "ping");
  expect(parseDeviceMsg(approved.send.mock.calls[0][0])).toStrictEqual({
    type: "status",
    role: "approved",
    hasPending: true,
  });

  // Pending ping when still pending returns pending status (without hasPending)
  deviceRoomSession.mockResolvedValueOnce({ status: "pending", hasPending: 1 });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toStrictEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });

  // Pending ping after rejection (session deleted) delivers rejection outcome
  pending.send.mockClear();
  deviceRoomSession.mockImplementationOnce(async () => {});
  deviceById.mockResolvedValueOnce({ id: pendingDeviceId, status: "rejected" });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "rejected",
  });
  expect(pending.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // Pending ping after approval delivers approved outcome and closes 1000
  pending.send.mockClear();
  pending.close.mockClear();
  deviceRoomSession.mockResolvedValueOnce({ status: "approved", hasPending: 0 });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(pending.close).toHaveBeenCalledWith(1000, "APPROVED");

  // Invalid message rejected
  await room.webSocketMessage(approved, JSON.stringify({ type: "sync" }));
  expect(approved.close).toHaveBeenCalledWith(1008, "INVALID_MESSAGE");

  // Rate limit closes socket
  approved.close.mockClear();
  rateLimit.mockResolvedValueOnce({ success: false });
  await room.webSocketMessage(approved, "ping");
  expect(approved.close).toHaveBeenCalledWith(1008, "RATE_LIMITED");
});

it("notifies recovery target pending sockets, isolates revokeOtherDevices and cross-user requests, and survives approved D1 errors", async () => {
  const approved = makeSocket("approved", "app-1");
  const pendingTarget = makeSocket("pending", "pend-1", pendingDeviceId);
  const pendingOther = makeSocket("pending", "pend-2", crypto.randomUUID());
  const room = createRoom([approved, pendingTarget, pendingOther]);

  // Recovery without revokeOtherDevices approves target pending socket and preserves peers
  approvedSessions.mockResolvedValueOnce([{ id: "app-1" }]);
  hasPendingDevices.mockResolvedValueOnce(true);
  const keepRes = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({
      userId,
      event: "recovered",
      targetDeviceId: pendingDeviceId,
      revokeOtherDevices: false,
    }),
  });
  expect(keepRes.status).toBe(204);
  expect(parseDeviceMsg(pendingTarget.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(pendingTarget.close).toHaveBeenCalledWith(1000, "APPROVED");
  expect(pendingOther.send).not.toHaveBeenCalled();
  expect(parseDeviceMsg(approved.send.mock.calls[0][0])).toStrictEqual({
    type: "devices",
    hasPending: true,
  });

  // Cross-user notification rejected with 403
  approved.send.mockClear();
  const wrongUser = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId: crypto.randomUUID(), event: "pending" }),
  });
  expect(wrongUser.status).toBe(403);
  expect(approved.send).not.toHaveBeenCalled();

  // D1 error in approvedSessions still delivers pending notifications and returns 500 for retry
  pendingTarget.send.mockClear();
  pendingTarget.close.mockClear();
  approvedSessions.mockRejectedValueOnce(new Error("D1_BUSY"));
  const failedApprovedRes = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({
      userId,
      event: "recovered",
      targetDeviceId: pendingDeviceId,
      revokeOtherDevices: true,
    }),
  });
  expect(failedApprovedRes.status).toBe(500);
  expect(parseDeviceMsg(pendingTarget.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "approved",
  });
  expect(parseDeviceMsg(pendingOther.send.mock.calls[0][0])).toStrictEqual({
    type: "approval",
    status: "revoked",
  });
});

it("retries transient DO notification failures with bounded attempts and closes broken sockets", async () => {
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  const delays: number[] = [];
  const fetchStub = vi
    .fn<() => Promise<Response>>()
    .mockRejectedValueOnce(new Error("DO_UNAVAILABLE"))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const doEnv = workerEnv({
    PAGES: {
      idFromName: (name: string) => name,
      get: () => ({ fetch: fetchStub }),
    },
  });

  const ok = await notifyDeviceRoom(
    doEnv,
    { userId, event: "approved", targetDeviceId: pendingDeviceId },
    { appOrigin: "https://veylo.app" },
    {
      delay: async (ms) => {
        delays.push(ms);
      },
    },
  );
  expect(ok).toBe(true);
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(delays).toStrictEqual([150, 450]);
  expect(errorSpy).not.toHaveBeenCalled();

  // Sustained failure stops after 3 attempts and logs once
  fetchStub.mockReset().mockResolvedValue(new Response(null, { status: 500 }));
  const failed = await notifyDeviceRoom(
    doEnv,
    { userId, event: "approved", targetDeviceId: pendingDeviceId },
    { appOrigin: "https://veylo.app" },
    { delay: async () => {} },
  );
  expect(failed).toBe(false);
  expect(fetchStub).toHaveBeenCalledTimes(3);
  expect(errorSpy).toHaveBeenCalledTimes(1);

  // Broken socket send closes the socket with 1011
  const broken = makeSocket("approved", "app-broken");
  broken.send.mockImplementation(() => {
    throw new Error("socket closed");
  });
  approvedSessions.mockResolvedValueOnce([{ id: "app-broken" }]);
  hasPendingDevices.mockResolvedValueOnce(false);
  const res = await createRoom([broken]).fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "pending", targetDeviceId: pendingDeviceId }),
  });
  expect(res.status).toBe(204);
  expect(broken.close).toHaveBeenCalledWith(1011, "CONNECTION_FAILED");
});

it("distinguishes revoked approved sockets from expired sessions on notifications and pings", async () => {
  const revokedId = crypto.randomUUID();
  const expiredSessionDevId = crypto.randomUUID();
  const revokedSocket = makeSocket("approved", "revoked-sess", revokedId);
  const expiredSessionSocket = makeSocket("approved", "logged-out-sess", expiredSessionDevId);
  const room = createRoom([revokedSocket, expiredSessionSocket]);

  approvedSessions.mockResolvedValueOnce([]);
  hasPendingDevices.mockResolvedValueOnce(false);
  revokedDeviceIds.mockResolvedValueOnce([revokedId]);
  const res = await room.fetch({
    url: "https://page.internal/devices",
    method: "POST",
    headers: new Headers(),
    json: async () => ({ userId, event: "revoked", targetDeviceId: revokedId }),
  });
  expect(res.status).toBe(204);
  expect(parseDeviceMsg(revokedSocket.send.mock.calls[0][0])).toStrictEqual({
    type: "status",
    role: "approved",
    status: "revoked",
  });
  expect(revokedSocket.close).toHaveBeenCalledWith(1008, "DEVICE_REVOKED");
  expect(expiredSessionSocket.send).not.toHaveBeenCalled();
  expect(expiredSessionSocket.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // Ping when session row is deleted: revoked device gets DEVICE_REVOKED, non-revoked gets SESSION_EXPIRED
  const pingRevoked = makeSocket("approved", "ping-rev", revokedId);
  const pingExpired = makeSocket("approved", "ping-exp", expiredSessionDevId);
  const pingRowRevoked = makeSocket("approved", "ping-row-rev", revokedId);
  const pingRoom = createRoom([pingRevoked, pingExpired, pingRowRevoked]);

  deviceRoomSession.mockImplementationOnce(async () => {});
  deviceById.mockResolvedValueOnce({ id: revokedId, status: "revoked" });
  await pingRoom.webSocketMessage(pingRevoked, "ping");
  expect(parseDeviceMsg(pingRevoked.send.mock.calls[0][0])).toStrictEqual({
    type: "status",
    role: "approved",
    status: "revoked",
  });
  expect(pingRevoked.close).toHaveBeenCalledWith(1008, "DEVICE_REVOKED");

  deviceRoomSession.mockImplementationOnce(async () => {});
  deviceById.mockResolvedValueOnce({ id: expiredSessionDevId, status: "approved" });
  await pingRoom.webSocketMessage(pingExpired, "ping");
  expect(pingExpired.send).not.toHaveBeenCalled();
  expect(pingExpired.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  deviceRoomSession.mockResolvedValueOnce({ status: "revoked", hasPending: 0 });
  await pingRoom.webSocketMessage(pingRowRevoked, "ping");
  expect(parseDeviceMsg(pingRowRevoked.send.mock.calls[0][0])).toStrictEqual({
    type: "status",
    role: "approved",
    status: "revoked",
  });
  expect(pingRowRevoked.close).toHaveBeenCalledWith(1008, "DEVICE_REVOKED");
});
