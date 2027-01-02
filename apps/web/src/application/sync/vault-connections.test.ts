import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Session, Workspace } from "@veylo/shared";

type VaultSocketConfig = {
  session: Session;
  changed: (cursor: number) => void;
  status: (status: string) => void;
  update: (update: Uint8Array) => void;
  failed: (error: unknown) => void;
  accessChanged: () => void;
  fallback: () => void;
};

type DeviceSocketConfig = {
  session: Session;
  onDevicesChanged: (event: { hasPending: boolean; live: boolean }) => void;
  onApprovalOutcome: (status: "approved" | "revoked") => Promise<void> | undefined;
  onApprovalFailure: (error: unknown) => void;
  onDeviceRevoked: () => void;
  onSessionExpired: () => void;
};

const { vaultSockets, deviceSockets } = vi.hoisted(() => ({
  vaultSockets: [] as Array<{
    config: VaultSocketConfig;
    workspaceId?: string;
    close: ReturnType<typeof vi.fn>;
  }>,
  deviceSockets: [] as Array<{
    role: "approved" | "pending";
    config: DeviceSocketConfig;
    close: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock("@/application/sync/page-socket.client", () => ({
  VaultSocket: class MockVaultSocket {
    close = vi.fn();
    constructor(
      public config: VaultSocketConfig,
      public workspaceId?: string,
    ) {
      vaultSockets.push(this);
    }
  },
}));

vi.mock("@/application/devices/device-socket.client", () => ({
  DeviceSocket: class MockDeviceSocket {
    close = vi.fn();
    constructor(
      public role: "approved" | "pending",
      public config: DeviceSocketConfig,
    ) {
      deviceSockets.push(this);
    }
  },
}));

import { VaultConnections } from "@/application/sync/vault-connections.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";

const approvedSession: Session = {
  userId: "user-1",
  deviceId: "dev-1",
  approved: true,
  hasGrant: true,
  rpId: "veylo.example",
  encryptedDisplayName: null,
};

const pendingSession: Session = {
  ...approvedSession,
  approved: false,
};

function makeActions() {
  return {
    approval: {
      handlePendingApprovalOutcome: vi.fn().mockResolvedValue(undefined),
    },
    errors: {
      report: vi.fn(),
    },
    session: {
      clearCloudSession: vi.fn(),
      lockRevokedDevice: vi.fn().mockResolvedValue(undefined),
    },
    sync: {
      pollSync: vi.fn(),
      reportSyncFailure: vi.fn(),
      syncHint: vi.fn().mockResolvedValue(undefined),
      syncInBackground: vi.fn(),
      syncSelection: vi.fn(),
      syncStatus: vi.fn().mockResolvedValue(undefined),
      syncUpdate: vi.fn(),
    },
  };
}

beforeEach(() => {
  vaultSockets.length = 0;
  deviceSockets.length = 0;
  useVault.reset();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
});

afterEach(() => {
  useVault.reset();
  vi.restoreAllMocks();
});

it("guards watchVault preconditions, forwards socket callbacks, tracks selection changes, and stops cleanly", () => {
  const runtime = new VaultRuntime();
  const actions = makeActions();
  const connections = new VaultConnections(runtime, actions);

  // Not open / unapproved -> returns undefined
  expect(connections.watchVault()).toBeUndefined();

  // Workspace with keyPending or revoked -> skipped
  const pendingWorkspace: Workspace & { name: string } = {
    id: "ws-pending",
    name: "Pending",
    ownerId: "user-1",
    metadata: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    role: "editor",
    access: {
      vaultId: "ws-pending",
      keyVersion: 1,
      wrappedKey: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    },
    keyPending: true,
  };
  useVault.setState({
    phase: "open",
    session: approvedSession,
    workspaceId: "ws-pending",
    workspaces: [pendingWorkspace],
  });
  expect(connections.watchVault()).toBeUndefined();

  // Open shared workspace -> connects VaultSocket with workspaceId
  const sharedWorkspace: Workspace & { name: string } = {
    id: "ws-shared",
    name: "Shared",
    ownerId: "user-1",
    metadata: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    role: "editor",
    access: {
      vaultId: "ws-shared",
      keyVersion: 1,
      wrappedKey: { v: 1, iv: "aXY", data: "ZGF0YQ" },
    },
  };
  useVault.setState({
    phase: "open",
    session: approvedSession,
    workspaceId: "ws-shared",
    workspaces: [sharedWorkspace],
    selected: "0195a000-0000-7000-8000-000000000001",
  });

  const stop = connections.watchVault();
  expect(stop).toBeTypeOf("function");
  expect(vaultSockets).toHaveLength(1);
  const sock = vaultSockets[0];
  expect(sock.workspaceId).toBe("ws-shared");

  // Trigger all callbacks while active
  sock.config.changed(42);
  expect(actions.sync.syncHint).toHaveBeenCalledWith(42, "ws-shared");

  sock.config.status("connected");
  expect(actions.sync.syncStatus).toHaveBeenCalledWith("connected", "ws-shared", "ws-shared");

  const bytes = new Uint8Array([1, 2, 3]);
  sock.config.update(bytes);
  expect(actions.sync.syncUpdate).toHaveBeenCalledWith(bytes, "ws-shared");

  sock.config.failed(new Error("boom"));
  expect(actions.errors.report).toHaveBeenCalledTimes(1);

  sock.config.accessChanged();
  expect(actions.sync.syncInBackground).toHaveBeenCalledWith({
    work: { workspaces: true, pull: true },
  });

  sock.config.fallback();
  expect(actions.sync.pollSync).toHaveBeenCalledTimes(1);

  // Selection change to another valid UUID triggers syncSelection
  useVault.setState({ selected: "0195a000-0000-7000-8000-000000000002" });
  expect(actions.sync.syncSelection).toHaveBeenCalledTimes(1);

  // Stop closes socket and ignores subsequent stale callbacks
  stop?.();
  expect(sock.close).toHaveBeenCalledTimes(1);
  expect(runtime.socket).toBeUndefined();
  expect(runtime.stopWatching).toBeUndefined();

  sock.config.changed(99);
  sock.config.status("closed");
  sock.config.update(new Uint8Array([9]));
  sock.config.failed(new Error("stale"));
  sock.config.accessChanged();
  sock.config.fallback();
  expect(actions.sync.syncHint).toHaveBeenCalledTimes(1);
  expect(actions.sync.pollSync).toHaveBeenCalledTimes(1);
});

it("handles watchDevices for both pending and approved sessions including revocation and session expiry", async () => {
  const runtime = new VaultRuntime();
  const actions = makeActions();
  const connections = new VaultConnections(runtime, actions);

  // No session -> returns undefined
  expect(connections.watchDevices()).toBeUndefined();

  // Approved session while not open -> returns undefined
  useVault.setState({ session: approvedSession, phase: "locked" });
  expect(connections.watchDevices()).toBeUndefined();

  // Pending session -> connects with role "pending"
  useVault.setState({ session: pendingSession, phase: "locked" });
  const onChanged = vi.fn();
  const stopPending = connections.watchDevices(onChanged);
  expect(stopPending).toBeTypeOf("function");
  expect(deviceSockets).toHaveLength(1);
  const pendingSock = deviceSockets[0];
  expect(pendingSock.role).toBe("pending");

  pendingSock.config.onDevicesChanged({ hasPending: true, live: true });
  expect(onChanged).toHaveBeenCalledWith({ hasPending: true, live: true });

  await pendingSock.config.onApprovalOutcome("approved");
  expect(actions.approval.handlePendingApprovalOutcome).toHaveBeenCalledWith("approved");

  pendingSock.config.onApprovalFailure(new Error("approval err"));
  expect(actions.sync.reportSyncFailure).toHaveBeenCalledTimes(1);

  pendingSock.config.onDeviceRevoked();
  expect(actions.approval.handlePendingApprovalOutcome).toHaveBeenCalledWith("revoked");

  pendingSock.config.onSessionExpired();
  expect(actions.session.clearCloudSession).toHaveBeenCalledWith(
    "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
  );

  stopPending?.();
  expect(pendingSock.close).toHaveBeenCalledTimes(1);
  expect(runtime.deviceSocket).toBeUndefined();

  // Approved session while open -> handles normal and ignoringDeviceExpiry paths
  useVault.setState({ session: approvedSession, phase: "open", error: "" });
  const stopApproved = connections.watchDevices();
  expect(deviceSockets).toHaveLength(2);
  const approvedSock = deviceSockets[1];
  expect(approvedSock.role).toBe("approved");

  approvedSock.config.onSessionExpired();
  expect(useVault.getState().error).toBe("同期にはパスキーでログインしてください");

  runtime.ignoringDeviceExpiry = true;
  useVault.setState({ error: "" });
  approvedSock.config.onSessionExpired();
  expect(useVault.getState().error).toBe("");

  approvedSock.config.onDeviceRevoked();
  expect(runtime.selfRevokedPending).toBe(true);
  expect(actions.session.lockRevokedDevice).not.toHaveBeenCalled();

  runtime.ignoringDeviceExpiry = false;
  approvedSock.config.onDeviceRevoked();
  expect(actions.session.lockRevokedDevice).toHaveBeenCalledWith(true);

  stopApproved?.();
  expect(approvedSock.close).toHaveBeenCalledTimes(1);
});
