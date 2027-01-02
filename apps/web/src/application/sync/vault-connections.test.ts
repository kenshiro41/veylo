import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { VaultConnections } from "@/application/sync/vault-connections.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { api, ApiError } from "@veylo/api-client";
import { type AwarenessMessage } from "@veylo/shared";
import { requireValue } from "../../../../../tests/fixtures/required";
import { FakeSocket, parseWsFrame } from "../../../../../tests/fixtures/socket";

const userId = crypto.randomUUID();
const deviceId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const pageId = crypto.randomUUID();
const nextPageId = crypto.randomUUID();
const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };

function createFixture() {
  const runtime = new VaultRuntime();
  const actions = {
    approval: { handlePendingApprovalOutcome: vi.fn(async () => "pending" as const) },
    collaboration: {
      handleSubscribed: vi.fn(),
      receiveAwareness: vi.fn(async (_message: AwarenessMessage) => undefined),
    },
    errors: { report: vi.fn() },
    session: {
      clearCloudSession: vi.fn(),
      lockRevokedDevice: vi.fn(async () => undefined),
    },
    sync: {
      pollSync: vi.fn(),
      reportSyncFailure: vi.fn(),
      syncHint: vi.fn(async () => undefined),
      syncInBackground: vi.fn(),
      syncSelection: vi.fn(),
      syncStatus: vi.fn(async () => undefined),
      syncUpdate: vi.fn(),
    },
  };
  useVault.reset({
    phase: "open",
    session: { userId, deviceId, approved: true },
    workspaceId,
    selected: pageId,
    workspaces: [
      {
        id: workspaceId,
        name: "Shared",
        ownerId: userId,
        metadata: null,
        access: { vaultId: workspaceId, keyVersion: 1, wrappedKey: envelope },
      },
    ],
  });
  return { runtime, actions, connections: new VaultConnections(runtime, actions) };
}

async function flushSessionProbe(assertion: () => void) {
  await vi.advanceTimersByTimeAsync(5000);
  vi.useRealTimers();
  try {
    await vi.waitFor(assertion);
  } finally {
    vi.useFakeTimers();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  useVault.reset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("forwards awareness and subscribed events for the active shared workspace socket", async () => {
  const { runtime, actions, connections } = createFixture();
  const stop = requireValue(connections.watchVault());
  await vi.advanceTimersByTimeAsync(0);
  const socket = requireValue(FakeSocket.instances.at(-1));
  expect(socket.url.searchParams.get("workspace")).toBe(workspaceId);
  socket.open();
  const status = { type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) };
  socket.deliver(status);
  expect(actions.sync.syncStatus).toHaveBeenCalledExactlyOnceWith(status, workspaceId, workspaceId);

  socket.deliver({ type: "sync", pageId, cursor: 42 });
  expect(actions.sync.syncHint).toHaveBeenCalledWith(42, workspaceId);

  const message: AwarenessMessage = {
    type: "awareness",
    pageId,
    senderId: crypto.randomUUID(),
    keyVersion: 1,
    envelope,
  };
  socket.deliver(message);
  expect(actions.collaboration.receiveAwareness).toHaveBeenCalledExactlyOnceWith(message);

  const history = { events: [], cursor: 0, more: false };
  const reading = requireValue(runtime.socket).read(0, pageId, true);
  const readFrame = parseWsFrame(requireValue(socket.sent.at(-1)));
  socket.deliver({ type: "history", id: readFrame.id, history });
  await expect(reading).resolves.toStrictEqual(history);
  expect(actions.collaboration.handleSubscribed).toHaveBeenCalledExactlyOnceWith(pageId);

  stop();
  expect(socket.readyState).toBe(3);
  expect(runtime.socket).toBeUndefined();
  expect(runtime.stopWatching).toBeUndefined();
});

it("syncs selection changes and ignores late frames from a detached or closed socket", async () => {
  const { runtime, actions, connections } = createFixture();
  const stop = requireValue(connections.watchVault());
  await vi.advanceTimersByTimeAsync(0);
  const socket = requireValue(FakeSocket.instances.at(-1));
  socket.open();
  const status = { type: "status", cursor: 0, keys: "a".repeat(64), workspaces: "b".repeat(64) };
  socket.deliver(status);

  useVault.setState({ selected: nextPageId });
  expect(actions.sync.syncSelection).toHaveBeenCalledTimes(1);

  const history = { events: [], cursor: 0, more: false };
  const detachedRead = requireValue(runtime.socket).read(0, nextPageId, true);
  const detachedFrame = parseWsFrame(requireValue(socket.sent.at(-1)));

  actions.sync.syncStatus.mockClear();
  actions.collaboration.receiveAwareness.mockClear();
  actions.collaboration.handleSubscribed.mockClear();
  actions.sync.syncSelection.mockClear();

  runtime.socket = undefined;
  socket.deliver(status);
  socket.deliver({
    type: "awareness",
    pageId: nextPageId,
    senderId: crypto.randomUUID(),
    keyVersion: 1,
    envelope,
  });
  socket.deliver({ type: "history", id: detachedFrame.id, history });
  await expect(detachedRead).resolves.toStrictEqual(history);
  useVault.setState({ selected: pageId });

  expect(actions.sync.syncStatus).not.toHaveBeenCalled();
  expect(actions.collaboration.receiveAwareness).not.toHaveBeenCalled();
  expect(actions.collaboration.handleSubscribed).not.toHaveBeenCalled();
  expect(actions.sync.syncSelection).not.toHaveBeenCalled();

  const reading = socket.sent.length;
  stop();
  expect(socket.readyState).toBe(3);
  expect(runtime.stopWatching).toBeUndefined();
  expect(socket.sent).toHaveLength(reading);
  useVault.setState({ selected: nextPageId });
  expect(actions.sync.syncSelection).not.toHaveBeenCalled();
});

it("guards watchVault preconditions and handles watchDevices for pending and approved sessions", async () => {
  const { runtime, actions, connections } = createFixture();
  vi.spyOn(api.v1, "me").mockRejectedValue(new ApiError(401, { error: "UNAUTHORIZED" }));

  // watchVault skips when locked or workspace is keyPending
  useVault.setState({ phase: "locked" });
  expect(connections.watchVault()).toBeUndefined();
  useVault.setState({
    phase: "open",
    workspaces: [
      {
        id: workspaceId,
        name: "Pending",
        ownerId: userId,
        metadata: null,
        keyPending: true,
        access: { vaultId: workspaceId, keyVersion: 1, wrappedKey: envelope },
      },
    ],
  });
  expect(connections.watchVault()).toBeUndefined();

  // watchDevices skips when no session or approved while locked
  useVault.setState({ session: null, phase: "locked" });
  expect(connections.watchDevices()).toBeUndefined();
  useVault.setState({ session: { userId, deviceId, approved: true }, phase: "locked" });
  expect(connections.watchDevices()).toBeUndefined();

  // Pending device socket handles approval outcome, revocation, and session expiry
  useVault.setState({ session: { userId, deviceId, approved: false }, phase: "locked" });
  const stopPending = requireValue(connections.watchDevices());
  await vi.advanceTimersByTimeAsync(0);
  const pendingSock = requireValue(FakeSocket.instances.at(-1));
  pendingSock.open();
  pendingSock.deliver({ type: "approval", status: "approved" });
  expect(actions.approval.handlePendingApprovalOutcome).toHaveBeenCalledWith("approved");
  stopPending();

  const stopPending2 = requireValue(connections.watchDevices());
  await vi.advanceTimersByTimeAsync(0);
  const pendingSock2 = requireValue(FakeSocket.instances.at(-1));
  pendingSock2.open();
  pendingSock2.deliver({ type: "approval", status: "revoked" });
  expect(actions.approval.handlePendingApprovalOutcome).toHaveBeenCalledWith("revoked");
  stopPending2();

  const stopPending3 = requireValue(connections.watchDevices());
  await vi.advanceTimersByTimeAsync(0);
  const pendingSock3 = requireValue(FakeSocket.instances.at(-1));
  pendingSock3.close(1006);
  await flushSessionProbe(() => {
    expect(actions.session.clearCloudSession).toHaveBeenCalledWith(
      "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
    );
  });
  stopPending3();
  expect(runtime.deviceSocket).toBeUndefined();

  // Approved device socket handles revocation and expiry with ignoringDeviceExpiry toggle
  useVault.setState({ session: { userId, deviceId, approved: true }, phase: "open", error: "" });
  const onDevicesChanged = vi.fn();
  const stopApproved = requireValue(connections.watchDevices(onDevicesChanged));
  await vi.advanceTimersByTimeAsync(0);
  const approvedSock = requireValue(FakeSocket.instances.at(-1));
  approvedSock.open();
  approvedSock.deliver({ type: "devices", hasPending: true });
  expect(onDevicesChanged).toHaveBeenCalledWith({ hasPending: true, live: true });

  runtime.ignoringDeviceExpiry = true;
  approvedSock.deliver({ type: "status", role: "approved", status: "revoked" });
  expect(runtime.selfRevokedPending).toBe(true);
  expect(actions.session.lockRevokedDevice).not.toHaveBeenCalled();
  stopApproved();

  runtime.ignoringDeviceExpiry = false;
  const stopApproved2 = requireValue(connections.watchDevices());
  await vi.advanceTimersByTimeAsync(0);
  const approvedSock2 = requireValue(FakeSocket.instances.at(-1));
  approvedSock2.open();
  approvedSock2.deliver({ type: "status", role: "approved", status: "revoked" });
  expect(actions.session.lockRevokedDevice).toHaveBeenCalledWith(true);
  stopApproved2();

  const stopApproved3 = requireValue(connections.watchDevices());
  await vi.advanceTimersByTimeAsync(0);
  const approvedSock3 = requireValue(FakeSocket.instances.at(-1));
  approvedSock3.open();
  approvedSock3.close(1008, "SESSION_EXPIRED");
  await flushSessionProbe(() => {
    expect(useVault.getState().error).toBe("同期にはパスキーでログインしてください");
  });
  stopApproved3();
});
