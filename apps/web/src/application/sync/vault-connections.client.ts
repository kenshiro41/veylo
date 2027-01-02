import * as v from "valibot";
import { type VaultErrors } from "@/application/account/session-failure.client";
import { type VaultAccountApproval } from "@/application/account/vault-account-approval.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { DeviceSocket } from "@/application/devices/device-socket.client";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { type PageCollaboration } from "@/application/pages/page-collaboration.client";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type Session, idSchema } from "@veylo/shared";

type Dependencies = {
  approval: Pick<VaultAccountApproval, "handlePendingApprovalOutcome">;
  collaboration: Pick<PageCollaboration, "handleSubscribed" | "receiveAwareness">;
  errors: Pick<VaultErrors, "report">;
  session: Pick<VaultAccountSession, "clearCloudSession" | "lockRevokedDevice">;
  sync: Pick<
    VaultSync,
    | "pollSync"
    | "reportSyncFailure"
    | "syncHint"
    | "syncInBackground"
    | "syncSelection"
    | "syncStatus"
    | "syncUpdate"
  >;
};
const set = useVault.setState;
const validSelectedId = (selected: string | null) =>
  selected && v.safeParse(idSchema, selected).success ? selected : null;
export class VaultConnections {
  constructor(
    private runtime: VaultRuntime,
    private actions: Dependencies,
  ) {}
  private createVaultSocket(session: Session, vaultId: string, workspaceId?: string) {
    const connection = new VaultSocket(
      {
        session,
        changed: (cursor) => {
          if (this.runtime.socket !== connection) return;
          this.actions.sync
            .syncHint(cursor, workspaceId)
            .catch(this.actions.sync.reportSyncFailure);
        },
        status: (status) => {
          if (this.runtime.socket !== connection) return;
          this.actions.sync
            .syncStatus(status, vaultId, workspaceId)
            .catch(this.actions.sync.reportSyncFailure);
        },
        update: (update) => {
          if (this.runtime.socket === connection) this.actions.sync.syncUpdate(update, vaultId);
        },
        awareness: (message) => {
          if (this.runtime.socket === connection) {
            this.actions.collaboration.receiveAwareness(message).catch(reportFrontendException);
          }
        },
        subscribed: (pageId) => {
          if (this.runtime.socket === connection) {
            this.actions.collaboration.handleSubscribed(pageId);
          }
        },
        failed: (error) => {
          if (this.runtime.socket === connection) this.actions.errors.report(error);
        },
        accessChanged: () => {
          if (this.runtime.socket === connection) {
            this.actions.sync.syncInBackground({ work: { workspaces: true, pull: true } });
          }
        },
        fallback: () => {
          if (this.runtime.socket === connection && navigator.onLine) this.actions.sync.pollSync();
        },
      },
      workspaceId,
    );
    return connection;
  }
  private watchSelection(connection: VaultSocket, vaultId: string) {
    let syncedSelection = validSelectedId(useVault.getState().selected);
    return useVault.subscribe((next) => {
      const currentSelected = validSelectedId(next.selected);
      if (
        next.workspaceId === vaultId &&
        currentSelected !== syncedSelection &&
        this.runtime.socket === connection
      ) {
        syncedSelection = currentSelected;
        this.actions.sync.syncSelection();
      }
    });
  }
  watchVault = () => {
    this.runtime.stopWatching?.();
    this.runtime.stopWatching = undefined;
    const state = useVault.getState();
    if (
      !state.session?.approved ||
      state.pendingKeys ||
      state.approvalRequest ||
      state.phase !== "open" ||
      !state.workspaceId
    ) {
      return;
    }
    const selected = state.workspaces.find((w) => w.id === state.workspaceId);
    if (selected?.keyPending || selected?.revoked) return;
    const workspaceId = selected?.access || selected?.grantRequired ? selected.id : undefined;
    const vaultId = state.workspaceId;
    const connection = this.createVaultSocket(state.session, vaultId, workspaceId);
    this.runtime.socket = connection;
    const unwatch = this.watchSelection(connection, vaultId);
    const stop = () => {
      unwatch();
      connection.close();
      if (this.runtime.socket === connection) this.runtime.socket = undefined;
      if (this.runtime.stopWatching === stop) this.runtime.stopWatching = undefined;
    };
    this.runtime.stopWatching = stop;
    return stop;
  };
  private handleDeviceSessionExpired(role: "approved" | "pending", connection: DeviceSocket) {
    if (this.runtime.deviceSocket !== connection) return;
    if (role === "pending") {
      this.actions.session.clearCloudSession(
        "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
      );
      return;
    }
    const suppress = this.runtime.ignoringDeviceExpiry;
    this.actions.session.clearCloudSession();
    if (!suppress) set({ error: "同期にはパスキーでログインしてください" });
  }

  private handleDeviceRevoked(role: "approved" | "pending", connection: DeviceSocket) {
    if (this.runtime.deviceSocket !== connection) return;
    if (role === "pending") {
      this.actions.approval
        .handlePendingApprovalOutcome("revoked")
        .catch(this.actions.sync.reportSyncFailure);
      return;
    }
    if (this.runtime.ignoringDeviceExpiry) {
      this.runtime.selfRevokedPending = true;
      return;
    }
    this.actions.session.lockRevokedDevice(true).catch(reportFrontendException);
  }

  watchDevices = (onDevicesChanged?: (event: { hasPending: boolean; live: boolean }) => void) => {
    this.runtime.stopWatchingDevices?.();
    this.runtime.stopWatchingDevices = undefined;
    const state = useVault.getState();
    if (!state.session) return;
    if (state.session.approved && state.phase !== "open") return;
    const role = state.session.approved ? "approved" : "pending";
    const connection = new DeviceSocket(role, {
      session: state.session,
      onDevicesChanged: (event) => {
        if (this.runtime.deviceSocket === connection) onDevicesChanged?.(event);
      },
      onApprovalOutcome: (status) =>
        this.runtime.deviceSocket === connection
          ? this.actions.approval.handlePendingApprovalOutcome(status)
          : undefined,
      onApprovalFailure: (error) => {
        if (this.runtime.deviceSocket === connection) this.actions.sync.reportSyncFailure(error);
      },
      onDeviceRevoked: () => this.handleDeviceRevoked(role, connection),
      onSessionExpired: () => this.handleDeviceSessionExpired(role, connection),
    });
    this.runtime.deviceSocket = connection;
    const stop = () => {
      connection.close();
      if (this.runtime.deviceSocket === connection) this.runtime.deviceSocket = undefined;
      if (this.runtime.stopWatchingDevices === stop) this.runtime.stopWatchingDevices = undefined;
    };
    this.runtime.stopWatchingDevices = stop;
    return stop;
  };
}
