import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { VaultConnections } from "@/application/sync/vault-connections.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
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
