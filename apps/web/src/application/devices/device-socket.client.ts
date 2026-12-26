import * as v from "valibot";
import { deviceScopeChanged } from "@/application/account/session-changes.client";
import {
  ManagedSocket,
  type ManagedSocketCloseContext,
  type ManagedSocketReconnectAction,
  type ManagedSocketVerifyOutcome,
} from "@/application/managed-socket.client";
import { api, ApiError } from "@veylo/api-client";
import { type Session, type DeviceSocketMessage, deviceSocketMessageSchema } from "@veylo/shared";

type DeviceSocketRole = "approved" | "pending";
type DeviceApprovalOutcome = "approved" | "rejected" | "revoked";
export type DeviceApprovalConfirmation = "confirmed" | "pending" | "expired";

type DeviceSocketCallbacks = {
  session: Session;
  onDevicesChanged?: (event: { hasPending: boolean; live: boolean }) => void;
  onApprovalOutcome?: (
    status: DeviceApprovalOutcome,
  ) => DeviceApprovalConfirmation | void | Promise<DeviceApprovalConfirmation | void>;
  onApprovalFailure?: (error: unknown) => void;
  onDeviceRevoked?: () => void;
  onSessionExpired: () => void;
};

const MAX_CONFIRM_ATTEMPTS = 5;
const CONFIRM_BASE_DELAY_MS = 1000;
const MAX_BACKOFF_MS = 30_000;

export class DeviceSocket {
  private connection: ManagedSocket;
  private confirmTimer?: ReturnType<typeof setTimeout>;
  private confirming = false;
  private pendingOutcome?: DeviceApprovalOutcome;
  private confirmAttempts = 0;

  constructor(
    private role: DeviceSocketRole,
    private callbacks: DeviceSocketCallbacks,
  ) {
    this.connection = new ManagedSocket({
      path: "/api/devices/socket",
      onMessage: (data, socket) => this.handleMessage(socket, data),
      onClose: (context) => this.handleClose(context),
      onOnline: () => this.resumePendingConfirmation(),
    });
    this.connection.start();
  }

  check = () => this.connection.check();

  resume = () => {
    if (this.connection.isStopped || !navigator.onLine) return false;
    if (this.resumePendingConfirmation()) return true;
    return this.connection.resume();
  };

  close() {
    this.clearConfirmTimer();
    this.confirming = false;
    this.pendingOutcome = undefined;
    this.confirmAttempts = 0;
    this.connection.close();
  }

  private clearConfirmTimer() {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
  }

  private handleMessage(socket: WebSocket, data: unknown) {
    if (typeof data !== "string") {
      socket.close();
      return;
    }
    try {
      const message = v.parse(deviceSocketMessageSchema, JSON.parse(data));
      this.dispatch(message);
    } catch {
      socket.close();
    }
  }

  private dispatch(message: DeviceSocketMessage) {
    if (message.type === "status") {
      this.connection.markAlive();
      this.handleStatus(message);
      return;
    }
    if (message.type === "devices") {
      if (this.role === "approved") {
        this.callbacks.onDevicesChanged?.({ hasPending: message.hasPending, live: true });
      }
      return;
    }
    if (this.role === "pending") this.triggerPendingOutcome(message.status);
  }

  private notifyRevoked() {
    this.close();
    if (this.callbacks.onDeviceRevoked) this.callbacks.onDeviceRevoked();
    else this.callbacks.onSessionExpired();
  }

  private handleStatus(message: Extract<DeviceSocketMessage, { type: "status" }>) {
    if (this.role === "approved") {
      if (message.status === "revoked") {
        this.notifyRevoked();
        return;
      }
      if (message.role === "approved") {
        this.callbacks.onDevicesChanged?.({
          hasPending: Boolean(message.hasPending),
          live: false,
        });
      }
      return;
    }
    if (message.role === "approved" || message.status === "approved") {
      this.triggerPendingOutcome("approved");
      return;
    }
    if (message.status === "rejected" || message.status === "revoked") {
      this.triggerPendingOutcome(message.status);
    }
  }

  private triggerPendingOutcome(status: DeviceApprovalOutcome) {
    if (this.connection.isStopped || this.role !== "pending") return;
    if (this.confirming || this.confirmTimer) return;
    this.pendingOutcome = status;
    this.confirmAttempts = 0;
    this.connection.cancelRetry();
    this.runPendingConfirmation(status);
  }

  private runPendingConfirmation(status: DeviceApprovalOutcome) {
    if (this.connection.isStopped || this.confirming) return;
    this.confirming = true;
    this.confirmAttempts++;
    try {
      const result = this.callbacks.onApprovalOutcome?.(status);
      if (result instanceof Promise) {
        result.then(
          (resolved) => this.finishPendingConfirmation(resolved),
          (error: unknown) => this.failPendingConfirmation(status, error),
        );
        return;
      }
      this.finishPendingConfirmation(result);
    } catch (error) {
      this.failPendingConfirmation(status, error);
    }
  }

  private finishPendingConfirmation(outcome: DeviceApprovalConfirmation | void) {
    this.confirming = false;
    if (this.connection.isStopped) return;
    if (outcome === "pending") {
      this.pendingOutcome = undefined;
      this.confirmAttempts = 0;
      if (!this.connection.socket && navigator.onLine) this.connection.reconnectNow();
      return;
    }
    this.close();
  }

  private failPendingConfirmation(status: DeviceApprovalOutcome, error: unknown) {
    this.confirming = false;
    if (this.connection.isStopped) return;
    if (this.confirmAttempts < MAX_CONFIRM_ATTEMPTS && navigator.onLine) {
      const delay = Math.min(
        CONFIRM_BASE_DELAY_MS * 2 ** (this.confirmAttempts - 1),
        MAX_BACKOFF_MS,
      );
      const wait = delay * (1 + Math.random() / 4);
      this.confirmTimer = setTimeout(() => {
        this.confirmTimer = undefined;
        this.runPendingConfirmation(status);
      }, wait);
      return;
    }
    if (this.confirmAttempts >= MAX_CONFIRM_ATTEMPTS) this.callbacks.onApprovalFailure?.(error);
  }

  private resumePendingConfirmation() {
    if (!this.pendingOutcome) return false;
    if (this.confirming) return true;
    this.clearConfirmTimer();
    this.confirmAttempts = 0;
    this.runPendingConfirmation(this.pendingOutcome);
    return true;
  }

  private handlePolicyClose(reason: string) {
    if (reason !== "DEVICE_REVOKED" && reason !== "SESSION_EXPIRED") return false;
    if (this.role === "pending" && this.callbacks.onApprovalOutcome) {
      this.triggerPendingOutcome("revoked");
      return true;
    }
    if (reason === "DEVICE_REVOKED") {
      this.notifyRevoked();
      return true;
    }
    return false;
  }

  private handleTerminalClose(code: number, reason: string) {
    if (code === 1008) return this.handlePolicyClose(reason);
    if (code === 1000 && reason === "APPROVED" && this.role === "pending") {
      this.triggerPendingOutcome("approved");
      return true;
    }
    return false;
  }

  private handleClose({
    code,
    reason,
    opened,
  }: ManagedSocketCloseContext): ManagedSocketReconnectAction {
    if (this.connection.isStopped || this.handleTerminalClose(code, reason)) {
      return "stop";
    }
    if (this.confirming || this.confirmTimer || this.pendingOutcome) return "stop";
    if (code === 1008 && reason === "SESSION_EXPIRED") {
      return { required: true, verify: () => this.probeSession() };
    }
    if (!opened) return { verify: () => this.probeSession() };
    return "reconnect";
  }

  private applyProbeSession(approved: boolean): ManagedSocketVerifyOutcome {
    if (this.connection.isStopped) return "stop";
    if (this.role === "pending" && approved) {
      this.triggerPendingOutcome("approved");
      return "stop";
    }
    if (this.role === "approved" && !approved) {
      this.close();
      this.callbacks.onSessionExpired();
      return "stop";
    }
    return "connect";
  }

  private handleProbeError(error: unknown): ManagedSocketVerifyOutcome {
    if (this.connection.isStopped) return "stop";
    if (error instanceof ApiError && error.status === 401) {
      if (this.role === "approved" && error.code === "DEVICE_REVOKED") {
        this.notifyRevoked();
        return "stop";
      }
      this.close();
      this.callbacks.onSessionExpired();
      return "stop";
    }
    return "retry";
  }

  private async probeSession(): Promise<() => ManagedSocketVerifyOutcome> {
    try {
      const me = await api.v1.me();
      if (deviceScopeChanged(this.callbacks.session, me)) {
        return () => this.handleProbeError(new ApiError(401, { error: "SESSION_CHANGED" }));
      }
      return () => this.applyProbeSession(me.approved);
    } catch (error) {
      return () => this.handleProbeError(error);
    }
  }
}
