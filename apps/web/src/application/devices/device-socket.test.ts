import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DeviceSocket } from "@/application/devices/device-socket.client";
import { requireValue } from "../../../../../tests/fixtures/required";

class MockSocket extends EventTarget {
  static OPEN = 1;
  static instances: MockSocket[] = [];
  readyState = 0;
  send = vi.fn();
  closeCalls: { code?: number; reason?: string }[] = [];

  constructor(readonly url: URL) {
    super();
    MockSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }

  close(code = 1000, reason = "") {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

const session = { userId: crypto.randomUUID(), deviceId: crypto.randomUUID(), approved: true };
let socketClient: DeviceSocket | undefined;
const onDevicesChanged = vi.fn();
const onApprovalOutcome = vi.fn();
const onSessionExpired = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  MockSocket.instances = [];
  onDevicesChanged.mockReset();
  onApprovalOutcome.mockReset();
  onSessionExpired.mockReset();
  vi.stubGlobal("WebSocket", MockSocket);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "AUTH_REQUIRED" }, { status: 401 })),
  );
});

afterEach(() => {
  socketClient?.close();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("connects approved sockets without periodic polling and delivers initial and live device events", async () => {
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  const ws = requireValue(MockSocket.instances.at(0));
  expect(ws.url.pathname).toBe("/api/devices/socket");
  ws.open();
  ws.message({ type: "status", role: "approved", hasPending: true });
  expect(onDevicesChanged).toHaveBeenCalledExactlyOnceWith({ hasPending: true, live: false });

  ws.message({ type: "devices", hasPending: false });
  expect(onDevicesChanged).toHaveBeenLastCalledWith({ hasPending: false, live: true });

  // No periodic ping/poll timer runs on idle open sockets
  await vi.advanceTimersByTimeAsync(120_000);
  expect(ws.send).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();

  // Explicit resume() sends one ping and clears check timer on status reply
  expect(socketClient.resume()).toBe(true);
  expect(ws.send).toHaveBeenCalledExactlyOnceWith("ping");
  ws.message({ type: "status", role: "approved", hasPending: false });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(ws.readyState).toBe(1);
});

it("delivers pending approval/rejection outcomes and stops reconnecting cleanly", async () => {
  socketClient = new DeviceSocket("pending", {
    session: { ...session, approved: false },
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  const ws = requireValue(MockSocket.instances.at(0));
  ws.open();
  ws.message({ type: "status", role: "pending", status: "pending" });
  expect(onApprovalOutcome).not.toHaveBeenCalled();
  // Pending client ignores any unexpected "devices" frame
  ws.message({ type: "devices", hasPending: true });
  expect(onDevicesChanged).not.toHaveBeenCalled();

  ws.message({ type: "approval", status: "approved" });
  expect(onApprovalOutcome).toHaveBeenCalledExactlyOnceWith("approved");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(MockSocket.instances).toHaveLength(1);
});

it("handles 1008 SESSION_EXPIRED, RATE_LIMITED backoff, and probe fallback on failed upgrades", async () => {
  const fetchMock = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: "SERVER_BUSY" }, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({
        ...session,
        approved: true,
      }),
    );
  vi.stubGlobal("fetch", fetchMock);

  socketClient = new DeviceSocket("pending", {
    session: { ...session, approved: false },
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  const first = requireValue(MockSocket.instances.at(0));
  first.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(onSessionExpired).not.toHaveBeenCalled();

  // Second probe returns approved: true -> triggers approval outcome without reconnect
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(onApprovalOutcome).toHaveBeenCalledExactlyOnceWith("approved"));
  expect(MockSocket.instances).toHaveLength(1);

  // Approved socket rate-limit backoff and 1008 SESSION_EXPIRED termination
  MockSocket.instances = [];
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  const second = requireValue(MockSocket.instances.at(0));
  second.open();
  second.close(1008, "RATE_LIMITED");
  expect(socketClient.resume()).toBe(true);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(MockSocket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(MockSocket.instances).toHaveLength(2);
  fetchMock.mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
  MockSocket.instances[1].close(1008, "SESSION_EXPIRED");
  await vi.advanceTimersByTimeAsync(60_000);
  await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(MockSocket.instances).toHaveLength(2);
});

it("re-establishes disconnected sockets on online event and times out unanswered resume pings", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  expect(MockSocket.instances).toHaveLength(0);

  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  window.dispatchEvent(new Event("online"));
  expect(MockSocket.instances).toHaveLength(1);
  const ws = MockSocket.instances[0];
  ws.open();
  ws.message({ type: "status", role: "approved", hasPending: false });

  expect(socketClient.resume()).toBe(true);
  expect(ws.send).toHaveBeenCalledWith("ping");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(ws.readyState).toBe(3);
  await vi.advanceTimersByTimeAsync(1000);
  expect(MockSocket.instances).toHaveLength(2);
});

it("retries pending approval confirmation with bounded backoff, stops on exhaustion, and resumes on focus/online", async () => {
  const onApprovalFailure = vi.fn();
  onApprovalOutcome
    .mockRejectedValueOnce(new Error("transient 1"))
    .mockRejectedValueOnce(new Error("transient 2"))
    .mockResolvedValueOnce("confirmed");

  socketClient = new DeviceSocket("pending", {
    session: { ...session, approved: false },
    onApprovalOutcome,
    onApprovalFailure,
    onSessionExpired,
  });
  const ws1 = requireValue(MockSocket.instances.at(0));
  ws1.open();
  ws1.message({ type: "approval", status: "approved" });
  await Promise.resolve();
  expect(onApprovalOutcome).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1000);
  expect(onApprovalOutcome).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(onApprovalOutcome).toHaveBeenCalledTimes(3));
  expect(onApprovalFailure).not.toHaveBeenCalled();

  // Exhaust 5 bounded retries -> stops automatic timers and reports once, then recovers on resume()
  MockSocket.instances = [];
  onApprovalOutcome.mockReset().mockRejectedValue(new Error("persistent 503"));
  socketClient = new DeviceSocket("pending", {
    session: { ...session, approved: false },
    onApprovalOutcome,
    onApprovalFailure,
    onSessionExpired,
  });
  const ws2 = requireValue(MockSocket.instances.at(0));
  ws2.open();
  ws2.message({ type: "approval", status: "approved" });
  await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000 + 8000);
  await vi.waitFor(() => expect(onApprovalFailure).toHaveBeenCalledTimes(1));
  expect(onApprovalOutcome).toHaveBeenCalledTimes(5);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onApprovalOutcome).toHaveBeenCalledTimes(5);

  onApprovalOutcome.mockResolvedValueOnce("confirmed");
  expect(socketClient.resume()).toBe(true);
  await vi.waitFor(() => expect(onApprovalOutcome).toHaveBeenCalledTimes(6));
});

it("confirms 1000 APPROVED close without prior frame, reconnects if still pending, and deduplicates duplicates", async () => {
  onApprovalOutcome.mockResolvedValueOnce("pending").mockResolvedValueOnce("confirmed");
  socketClient = new DeviceSocket("pending", {
    session: { ...session, approved: false },
    onApprovalOutcome,
    onSessionExpired,
  });
  const ws1 = requireValue(MockSocket.instances.at(0));
  ws1.open();
  ws1.close(1000, "APPROVED");
  await vi.waitFor(() => expect(MockSocket.instances).toHaveLength(2));
  expect(onApprovalOutcome).toHaveBeenCalledExactlyOnceWith("approved");

  // Deduplicate simultaneous approval frames and close frames while async confirmation is in flight
  const deferred = Promise.withResolvers<"confirmed">();
  onApprovalOutcome.mockReset().mockReturnValueOnce(deferred.promise);
  const ws2 = requireValue(MockSocket.instances.at(1));
  ws2.open();
  ws2.message({ type: "approval", status: "approved" });
  ws2.message({ type: "approval", status: "approved" });
  ws2.close(1000, "APPROVED");
  expect(onApprovalOutcome).toHaveBeenCalledTimes(1);
  deferred.resolve("confirmed");
  await Promise.resolve();
});

it("notifies onDeviceRevoked on revoked status, 1008 DEVICE_REVOKED close, and 401 DEVICE_REVOKED probe without calling onSessionExpired", async () => {
  const onDeviceRevoked = vi.fn();

  // Case 1: live status: "revoked" message on approved socket
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onDeviceRevoked,
    onSessionExpired,
  });
  const ws1 = requireValue(MockSocket.instances.at(0));
  ws1.open();
  ws1.message({ type: "status", role: "approved", status: "revoked" });
  expect(onDeviceRevoked).toHaveBeenCalledTimes(1);
  expect(onSessionExpired).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(MockSocket.instances).toHaveLength(1);

  // Case 2: terminal close 1008 DEVICE_REVOKED
  MockSocket.instances = [];
  onDeviceRevoked.mockReset();
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onDeviceRevoked,
    onSessionExpired,
  });
  const ws2 = requireValue(MockSocket.instances.at(0));
  ws2.open();
  ws2.close(1008, "DEVICE_REVOKED");
  expect(onDeviceRevoked).toHaveBeenCalledTimes(1);
  expect(onSessionExpired).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(MockSocket.instances).toHaveLength(1);

  // Case 3: failed upgrade probe returning 401 DEVICE_REVOKED
  MockSocket.instances = [];
  onDeviceRevoked.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "DEVICE_REVOKED" }, { status: 401 })),
  );
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onDeviceRevoked,
    onSessionExpired,
  });
  requireValue(MockSocket.instances.at(0)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(onDeviceRevoked).toHaveBeenCalledTimes(1));
  expect(onSessionExpired).not.toHaveBeenCalled();

  // Case 4: failed upgrade probe returning 401 SESSION_EXPIRED only calls onSessionExpired
  MockSocket.instances = [];
  onDeviceRevoked.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 })),
  );
  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onDeviceRevoked,
    onSessionExpired,
  });
  requireValue(MockSocket.instances.at(0)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalledTimes(1));
  expect(onDeviceRevoked).not.toHaveBeenCalled();
});

async function settleResponse(
  deferred: { resolve: (value: Response) => void },
  body: unknown,
  init?: ResponseInit,
) {
  const response = Response.json(body, init);
  const bodyRead = Promise.withResolvers<void>();
  const originalText = response.text.bind(response);
  response.text = async () => {
    const text = await originalText();
    bodyRead.resolve();
    return text;
  };
  deferred.resolve(response);
  await bodyRead.promise;
  await vi.advanceTimersByTimeAsync(0);
}

it("ignores stale session probe responses after resume() establishes a newer connection", async () => {
  const onDeviceRevoked = vi.fn();
  const staleRevoked = Promise.withResolvers<Response>();
  const staleUnapproved = Promise.withResolvers<Response>();
  const fetchMock = vi
    .fn<() => Promise<Response>>()
    .mockReturnValueOnce(staleRevoked.promise)
    .mockReturnValueOnce(staleUnapproved.promise);
  vi.stubGlobal("fetch", fetchMock);

  socketClient = new DeviceSocket("approved", {
    session,
    onDevicesChanged,
    onDeviceRevoked,
    onSessionExpired,
  });
  requireValue(MockSocket.instances.at(0)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  expect(socketClient.resume()).toBe(true);
  const second = requireValue(MockSocket.instances.at(1));
  second.open();
  second.message({ type: "status", role: "approved", hasPending: false });

  await settleResponse(staleRevoked, { error: "DEVICE_REVOKED" }, { status: 401 });
  expect(onDeviceRevoked).not.toHaveBeenCalled();
  expect(onSessionExpired).not.toHaveBeenCalled();
  expect(second.readyState).toBe(1);

  second.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  requireValue(MockSocket.instances.at(2)).close(1006, "");
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  expect(socketClient.resume()).toBe(true);
  const fourth = requireValue(MockSocket.instances.at(3));
  fourth.open();
  await settleResponse(staleUnapproved, {
    userId: crypto.randomUUID(),
    deviceId: crypto.randomUUID(),
    approved: false,
  });
  expect(onSessionExpired).not.toHaveBeenCalled();
  expect(fourth.readyState).toBe(1);
});

it("stops the old device socket when rotation changes the device", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ ...session, deviceId: crypto.randomUUID() }));
  socketClient = new DeviceSocket("approved", { session, onSessionExpired });
  MockSocket.instances[0].open();
  MockSocket.instances[0].close(1008, "SESSION_EXPIRED");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(onSessionExpired).toHaveBeenCalledTimes(1));
  expect(socketClient.resume()).toBe(false);
  expect(MockSocket.instances).toHaveLength(1);
});

it("reconnects an approved socket after rotation with the same device cookie", async () => {
  const probe = vi.fn(async () => Response.json(session));
  vi.stubGlobal("fetch", probe);
  socketClient = new DeviceSocket("approved", { session, onSessionExpired });
  MockSocket.instances[0].open();
  MockSocket.instances[0].close(1008, "SESSION_EXPIRED");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(MockSocket.instances).toHaveLength(2));
  expect(probe).toHaveBeenCalledWith("/api/me", expect.anything());
  expect(onSessionExpired).not.toHaveBeenCalled();
});
