import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  ManagedSocket,
  type ManagedSocketVerifyOutcome,
} from "@/application/managed-socket.client";
import { requireValue } from "../../../../tests/fixtures/required";

class FakeSocket extends EventTarget {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  send = vi.fn();

  constructor(readonly url: URL) {
    super();
    FakeSocket.instances.push(this);
  }

  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }

  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  error() {
    this.dispatchEvent(new Event("error"));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

let online = true;
let windowTarget: EventTarget;
let managed: ManagedSocket | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  FakeSocket.instances = [];
  online = true;
  windowTarget = new EventTarget();
  vi.stubGlobal("window", windowTarget);
  vi.stubGlobal("location", { origin: "https://veylo.example", protocol: "https:" });
  vi.stubGlobal("navigator", {
    get onLine() {
      return online;
    },
  });
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  managed?.close();
  managed = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("builds wss/ws URLs with params and appends reconnect=1 from the second connection", async () => {
  const onMessage = vi.fn();
  managed = new ManagedSocket({
    path: "/api/sync/socket",
    params: { notify: "selective", workspace: undefined },
    onMessage,
  });
  managed.start();

  const first = requireValue(FakeSocket.instances.at(0));
  expect(first.url.toString()).toBe("wss://veylo.example/api/sync/socket?notify=selective");
  first.open();
  first.close(1006, "");

  await vi.advanceTimersByTimeAsync(1000);
  const second = requireValue(FakeSocket.instances.at(1));
  expect(second.url.toString()).toBe(
    "wss://veylo.example/api/sync/socket?notify=selective&reconnect=1",
  );

  managed.close();
  vi.stubGlobal("location", { origin: "http://localhost:8787", protocol: "http:" });
  managed = new ManagedSocket({ path: "/api/devices/socket", onMessage });
  managed.start();
  expect(requireValue(FakeSocket.instances.at(2)).url.toString()).toBe(
    "ws://localhost:8787/api/devices/socket",
  );
});

it("supports optional pingOnOpen and heartbeat without scheduling pings when omitted", async () => {
  managed = new ManagedSocket({
    path: "/api/devices/socket",
    onMessage: vi.fn(),
  });
  managed.start();
  const quiet = requireValue(FakeSocket.instances.at(0));
  quiet.open();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(quiet.send).not.toHaveBeenCalled();
  managed.close();

  managed = new ManagedSocket({
    path: "/api/sync/socket",
    pingOnOpen: true,
    heartbeatMs: 60_000,
    onMessage: vi.fn(),
  });
  managed.start();
  const active = requireValue(FakeSocket.instances.at(1));
  active.open();
  expect(active.send).toHaveBeenCalledExactlyOnceWith("ping");
  managed.markAlive();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(active.send).toHaveBeenCalledTimes(2);
  // Unanswered ping times out after 10s and closes the socket
  await vi.advanceTimersByTimeAsync(10_000);
  expect(active.readyState).toBe(3);
});

it("recovers when ping send throws synchronously and ignores stale socket events", async () => {
  const onMessage = vi.fn();
  const onClose = vi.fn();
  managed = new ManagedSocket({
    path: "/api/sync/socket",
    onMessage,
    onClose,
  });
  managed.start();
  const first = requireValue(FakeSocket.instances.at(0));
  first.open();
  first.send.mockImplementationOnce(() => {
    throw new Error("broken pipe");
  });
  expect(managed.check()).toBe(false);
  expect(first.readyState).toBe(3);
  expect(onClose).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(1000);
  const second = requireValue(FakeSocket.instances.at(1));
  second.open();

  // Stale events from the first socket are ignored
  first.message("stale");
  first.dispatchEvent(new CloseEvent("close", { code: 1006, reason: "" }));
  expect(onMessage).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(1);

  second.message("fresh");
  expect(onMessage).toHaveBeenCalledExactlyOnceWith("fresh", second);
});

it("applies exponential backoff with jitter, rate-limit cooldown, and online recovery", async () => {
  vi.mocked(Math.random).mockReturnValue(0.8);
  online = false;
  const onOnline = vi.fn(() => false);
  managed = new ManagedSocket({
    path: "/api/devices/socket",
    onMessage: vi.fn(),
    onOnline,
  });
  managed.start();
  expect(FakeSocket.instances).toHaveLength(0);

  online = true;
  windowTarget.dispatchEvent(new Event("online"));
  expect(onOnline).toHaveBeenCalledTimes(1);
  expect(FakeSocket.instances).toHaveLength(1);

  const first = FakeSocket.instances[0];
  first.open();
  first.close(1008, "RATE_LIMITED");
  expect(managed.resume()).toBe(true);
  expect(managed.reconnectNow()).toBe(false);
  expect(FakeSocket.instances).toHaveLength(1);

  await vi.advanceTimersByTimeAsync(71_999);
  expect(FakeSocket.instances).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(FakeSocket.instances).toHaveLength(2);

  // Backoff resets on markAlive()
  const second = FakeSocket.instances[1];
  second.open();
  managed.markAlive();
  second.close(1006, "");
  await vi.advanceTimersByTimeAsync(1200);
  expect(FakeSocket.instances).toHaveLength(3);
});

it("cancels in-flight verification on explicit close or reconnectNow without invoking stale appliers", async () => {
  const closeApply = vi.fn<() => ManagedSocketVerifyOutcome>(() => "connect");
  const closeVerify = Promise.withResolvers<() => ManagedSocketVerifyOutcome>();
  managed = new ManagedSocket({
    path: "/api/sync/socket",
    onMessage: vi.fn(),
    onClose: () => ({ verify: () => closeVerify.promise }),
  });
  managed.start();
  requireValue(FakeSocket.instances.at(0)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);

  // Explicit close during in-flight verify prevents stale applier and reconnect
  managed.close();
  closeVerify.resolve(closeApply);
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(closeApply).not.toHaveBeenCalled();
  expect(FakeSocket.instances).toHaveLength(1);

  // reconnectNow() during in-flight verify supersedes old generation on both resolve and reject
  const staleApply = vi.fn<() => ManagedSocketVerifyOutcome>(() => "stop");
  const staleResolve = Promise.withResolvers<() => ManagedSocketVerifyOutcome>();
  const staleReject = Promise.withResolvers<() => ManagedSocketVerifyOutcome>();
  const verifiers = [() => staleResolve.promise, () => staleReject.promise];
  let idx = 0;
  managed = new ManagedSocket({
    path: "/api/sync/socket",
    onMessage: vi.fn(),
    onClose: () => ({ verify: verifiers[idx++] }),
  });
  managed.start();
  requireValue(FakeSocket.instances.at(1)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);

  // New generation established via reconnectNow() before old verification resolves
  expect(managed.reconnectNow()).toBe(true);
  const nextSocket = requireValue(FakeSocket.instances.at(2));
  nextSocket.open();
  staleResolve.resolve(staleApply);
  await Promise.resolve();
  expect(staleApply).not.toHaveBeenCalled();
  expect(nextSocket.readyState).toBe(1);

  // Next disconnect starts second verify; reconnectNow() supersedes it before rejection
  nextSocket.close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  expect(managed.reconnectNow()).toBe(true);
  const thirdSocket = requireValue(FakeSocket.instances.at(3));
  thirdSocket.open();
  staleReject.reject(new Error("stale failure"));
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(5000);
  expect(thirdSocket.readyState).toBe(1);
  expect(FakeSocket.instances).toHaveLength(4);
  managed.close();

  // Verify rejecting schedules retry; applier returning "stop" halts reconnection
  const verifySeq = vi
    .fn<() => Promise<() => ManagedSocketVerifyOutcome>>()
    .mockRejectedValueOnce(new Error("transient"))
    .mockResolvedValueOnce(() => "stop");
  managed = new ManagedSocket({
    path: "/api/sync/socket",
    onMessage: vi.fn(),
    onClose: () => ({ verify: verifySeq }),
  });
  managed.start();
  requireValue(FakeSocket.instances.at(4)).close(1006, "");
  await vi.advanceTimersByTimeAsync(1000);
  await vi.waitFor(() => expect(verifySeq).toHaveBeenCalledTimes(1));
  await vi.advanceTimersByTimeAsync(2000);
  await vi.waitFor(() => expect(verifySeq).toHaveBeenCalledTimes(2));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(FakeSocket.instances).toHaveLength(5);
});

it("honors onOnline suppression and closes sockets opened after teardown", () => {
  online = false;
  managed = new ManagedSocket({
    path: "/api/devices/socket",
    onMessage: vi.fn(),
    onOnline: () => true,
  });
  managed.start();
  online = true;
  windowTarget.dispatchEvent(new Event("online"));
  expect(FakeSocket.instances).toHaveLength(0);
  managed.close();

  // Connecting socket that fires open after close() is immediately closed
  managed = new ManagedSocket({
    path: "/api/devices/socket",
    onMessage: vi.fn(),
  });
  managed.start();
  const ws = requireValue(FakeSocket.instances.at(0));
  managed.close();
  ws.readyState = 1;
  ws.dispatchEvent(new Event("open"));
  expect(ws.readyState).toBe(3);
});
