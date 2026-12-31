import { QueryClient } from "@tanstack/react-query";
import { createElement, StrictMode } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { subscribeDeviceConnection } from "@/application/lifecycle/device-connection.client";
import * as Vault from "@/application/vault.client";
import { useDeviceNotifications } from "@/ui/hooks/use-device-notifications";
import { queryKeys } from "@/ui/query-client";
import { type DeviceSocketMessage } from "@veylo/shared";
import { requireValue } from "../../../../../tests/fixtures/required";

vi.mock("@/application/vault.client", async (importOriginal) => ({
  ...(await importOriginal<typeof Vault>()),
  listDevicesAndRememberRevocations: async () => [],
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

function Notifications() {
  useDeviceNotifications(queryClient);
  return null;
}

function mount() {
  flushSync(() => root.render(createElement(StrictMode, null, createElement(Notifications))));
}

beforeEach(() => {
  sockets.length = 0;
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
