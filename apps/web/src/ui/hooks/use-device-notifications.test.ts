import { QueryClient } from "@tanstack/react-query";
import { createElement, StrictMode, useEffect } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { subscribeDeviceConnection } from "@/application/lifecycle/device-connection.client";
import * as Vault from "@/application/vault.client";
import { useDeviceNotifications } from "@/ui/hooks/use-device-notifications";
import { queryKeys } from "@/ui/query-client";
import { type Device, type DeviceSocketMessage } from "@veylo/shared";
import { requireValue } from "../../../../../tests/fixtures/required";

const listDevicesMock = vi.hoisted(() => vi.fn<() => Promise<Device[]>>(async () => []));

vi.mock("@/application/vault.client", async (importOriginal) => ({
  ...(await importOriginal<typeof Vault>()),
  listDevicesAndRememberRevocations: () => listDevicesMock(),
}));

const sockets: TestSocket[] = [];
class TestSocket extends EventTarget {
  close = vi.fn();

  constructor() {
    super();
    sockets.push(this);
  }

  receive(message: DeviceSocketMessage) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  }
}

const session = {
  approved: true,
  userId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
};
let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;
let stopConnection: () => void;
let latest: ReturnType<typeof useDeviceNotifications> | undefined;

function Notifications() {
  const value = useDeviceNotifications(queryClient);
  useEffect(() => {
    latest = value;
  });
  return null;
}

function mount() {
  flushSync(() => root.render(createElement(StrictMode, null, createElement(Notifications))));
}

function pendingDevice(id: string): Device {
  return {
    id,
    name: "New Device",
    status: "pending",
    createdAt: 1_700_000_000_000,
    lastSeenAt: 1_700_000_000_000,
    approvedAt: null,
    keyFingerprint: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  };
}

beforeEach(() => {
  sockets.length = 0;
  latest = undefined;
  listDevicesMock.mockReset();
  listDevicesMock.mockResolvedValue([]);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  vi.stubGlobal("WebSocket", TestSocket);
  queryClient = new QueryClient();
  Vault.useVault.setState({ session, phase: "open" });
  stopConnection = subscribeDeviceConnection();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  stopConnection();
  container.remove();
  queryClient.clear();
  Vault.useVault.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps the notification socket on session refresh and replaces it on device change", () => {
  mount();
  const connections = sockets.length;
  const socket = requireValue(sockets.at(-1));

  flushSync(() => Vault.useVault.setState({ session: { ...session } }));
  expect(sockets).toHaveLength(connections);
  expect(socket.close).not.toHaveBeenCalled();

  flushSync(() =>
    Vault.useVault.setState({ session: { ...session, deviceId: crypto.randomUUID() } }),
  );
  expect(sockets).toHaveLength(connections + 1);
  expect(socket.close).toHaveBeenCalledTimes(1);
});

it("invalidates each query once for a live notification batched with initial status", () => {
  const invalidate = vi.spyOn(queryClient, "invalidateQueries");
  mount();
  const socket = requireValue(sockets.at(-1));
  flushSync(() => {
    socket.receive({ type: "status", role: "approved", hasPending: true });
    expect(invalidate).not.toHaveBeenCalled();
    socket.receive({ type: "devices", hasPending: true });
  });

  expect(invalidate.mock.calls).toStrictEqual([
    [{ queryKey: queryKeys.devices(session.userId, session.deviceId) }],
    [
      {
        queryKey: queryKeys.deviceSettings(session.userId, session.deviceId),
        refetchType: "active",
      },
    ],
  ]);
});

it("retains the device connection without a screen and replays pending status on return", async () => {
  mount();
  const socket = requireValue(sockets.at(-1));
  const connections = sockets.length;
  flushSync(() => root.render(null));
  socket.receive({ type: "status", role: "approved", hasPending: true });
  expect(socket.close).not.toHaveBeenCalled();
  mount();
  expect(sockets).toHaveLength(connections);
  expect(socket.close).not.toHaveBeenCalled();
  const queryKey = queryKeys.devices(session.userId, session.deviceId);
  await expect.poll(() => queryClient.getQueryState(queryKey)?.status).toBe("success");
  flushSync(() => Vault.useVault.setState({ phase: "locked" }));
  expect(socket.close).toHaveBeenCalledTimes(1);
});

it("opens and closes the modal, defers pending devices, resets state, and removes queries when pending clears", async () => {
  const pending = pendingDevice(crypto.randomUUID());
  listDevicesMock.mockResolvedValue([pending]);
  const removeSpy = vi.spyOn(queryClient, "removeQueries");
  mount();
  const socket = requireValue(sockets.at(-1));
  const queryKey = queryKeys.devices(session.userId, session.deviceId);

  flushSync(() => requireValue(latest).openModal());
  expect(requireValue(latest).modalOpen).toBe(true);
  await expect.poll(() => requireValue(latest).pendingDevices).toHaveLength(1);

  // Closing while pending devices remain keeps the query cached.
  flushSync(() => requireValue(latest).closeModal());
  expect(requireValue(latest).modalOpen).toBe(false);
  expect(removeSpy).not.toHaveBeenCalled();

  // Deferring hides the current pending devices; resetting restores state.
  flushSync(() => requireValue(latest).defer());
  expect(requireValue(latest).pendingDevices).toHaveLength(0);
  flushSync(() => requireValue(latest).reset());
  expect(requireValue(latest).modalOpen).toBe(false);

  // Opening and closing when there are no pending devices removes the query.
  queryClient.removeQueries({ queryKey });
  removeSpy.mockClear();
  listDevicesMock.mockResolvedValue([]);
  flushSync(() => requireValue(latest).openModal());
  await expect.poll(() => requireValue(latest).pendingDevices).toHaveLength(0);
  flushSync(() => requireValue(latest).closeModal());
  expect(removeSpy).toHaveBeenCalledWith({ queryKey });

  // Receiving hasPending: false after hasPending: true clears fetchScope and removes queries.
  removeSpy.mockClear();
  flushSync(() => socket.receive({ type: "status", role: "approved", hasPending: true }));
  flushSync(() => socket.receive({ type: "devices", hasPending: false }));
  expect(removeSpy).toHaveBeenCalledWith({ queryKey });
});
