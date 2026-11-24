import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { requireValue } from "../../../../tests/fixtures/required";
import { DeviceSocket } from "./device-socket.client";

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

let socketClient: DeviceSocket | undefined;
const onDevicesChanged = vi.fn();
const onApprovalOutcome = vi.fn();
const onSessionExpired = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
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
        userId: crypto.randomUUID(),
        deviceId: crypto.randomUUID(),
        approved: true,
      }),
    );
  vi.stubGlobal("fetch", fetchMock);

  socketClient = new DeviceSocket("pending", {
    onDevicesChanged,
    onApprovalOutcome,
    onSessionExpired,
  });
  const first = requireValue(MockSocket.instances.at(0));
  first.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(onSessionExpired).not.toHaveBeenCalled();

  // Second probe returns approved: true -> triggers approval outcome without reconnect
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(onApprovalOutcome).toHaveBeenCalledExactlyOnceWith("approved"));
  expect(MockSocket.instances).toHaveLength(1);

  // Approved socket rate-limit backoff and 1008 SESSION_EXPIRED termination
  MockSocket.instances = [];
  socketClient = new DeviceSocket("approved", {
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
  MockSocket.instances[1].close(1008, "SESSION_EXPIRED");
  expect(onSessionExpired).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(MockSocket.instances).toHaveLength(2);
});

it("re-establishes disconnected sockets on online event and times out unanswered resume pings", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  socketClient = new DeviceSocket("approved", {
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
