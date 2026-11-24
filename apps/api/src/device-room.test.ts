import { deviceSocketMessageSchema } from "../../../packages/shared/src/index";
import { workerEnv, unavailable } from "../../../tests/fixtures/cloudflare";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { type Env } from "./index";

const userId = legacy.bundle.id;
const approvedDeviceId = crypto.randomUUID();
const pendingDeviceId = crypto.randomUUID();

const deviceRoomSession = vi.fn();
const approvedSessions = vi.fn();
const hasPendingDevices = vi.fn();
const deviceById = vi.fn();

vi.mock("@veylo/db", () => ({
  D1AccountRepository: class {
    deviceRoomSession = deviceRoomSession;
    approvedSessions = approvedSessions;
    hasPendingDevices = hasPendingDevices;
    deviceById = deviceById;
  },
  D1ItemRepository: vi.fn(),
}));

const { PageRoom } = await import("./page-room");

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
  return deviceSocketMessageSchema.parse(JSON.parse(raw));
}

let rateLimit: ReturnType<typeof vi.fn<() => Promise<{ success: boolean }>>>;
let env: Env;

beforeEach(() => {
  deviceRoomSession.mockReset();
  approvedSessions.mockReset();
  hasPendingDevices.mockReset();
  deviceById.mockReset();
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
  expect(parseDeviceMsg(approved1.send.mock.calls[0][0])).toEqual({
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
  expect(parseDeviceMsg(approved1.send.mock.calls[0][0])).toEqual({
    type: "devices",
    hasPending: false,
  });
  expect(parseDeviceMsg(pendingTarget.send.mock.calls[0][0])).toEqual({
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
  expect(parseDeviceMsg(pendingOther.send.mock.calls[0][0])).toEqual({
    type: "approval",
    status: "revoked",
  });
  expect(pendingOther.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");
});

it("handles ping status checks, rejection/approval transitions, rate limiting, and invalid messages", async () => {
  const approved = makeSocket("approved", "app-1");
  const pending = makeSocket("pending", "pend-1", pendingDeviceId);
  const room = createRoom([approved, pending]);

  // Approved ping returns current hasPending
  deviceRoomSession.mockResolvedValueOnce({ status: "approved", hasPending: 1 });
  await room.webSocketMessage(approved, "ping");
  expect(parseDeviceMsg(approved.send.mock.calls[0][0])).toEqual({
    type: "status",
    role: "approved",
    hasPending: true,
  });

  // Pending ping when still pending returns pending status (without hasPending)
  deviceRoomSession.mockResolvedValueOnce({ status: "pending", hasPending: 1 });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toEqual({
    type: "status",
    role: "pending",
    status: "pending",
  });

  // Pending ping after rejection (session deleted) delivers rejection outcome
  pending.send.mockClear();
  deviceRoomSession.mockImplementationOnce(async () => {});
  deviceById.mockResolvedValueOnce({ id: pendingDeviceId, status: "rejected" });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toEqual({
    type: "approval",
    status: "rejected",
  });
  expect(pending.close).toHaveBeenCalledWith(1008, "SESSION_EXPIRED");

  // Pending ping after approval delivers approved outcome and closes 1000
  pending.send.mockClear();
  pending.close.mockClear();
  deviceRoomSession.mockResolvedValueOnce({ status: "approved", hasPending: 0 });
  await room.webSocketMessage(pending, "ping");
  expect(parseDeviceMsg(pending.send.mock.calls[0][0])).toEqual({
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
