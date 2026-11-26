import * as vb from "valibot";
import { api, ApiError } from "@veylo/api-client";
import { type DeviceSocketMessage, deviceSocketMessageSchema, isRecord } from "@veylo/shared";

export type DeviceSocketRole = "approved" | "pending";
export type DeviceApprovalOutcome = "approved" | "rejected" | "revoked";
export type DeviceApprovalConfirmation = "confirmed" | "pending" | "expired";

export type DeviceSocketCallbacks = {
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
  private socket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private confirmTimer?: ReturnType<typeof setTimeout>;
  private confirming = false;
  private pendingOutcome?: DeviceApprovalOutcome;
  private confirmAttempts = 0;
  private delay = 1000;
  private rateLimitedUntil = 0;
  private hasConnected = false;

  constructor(
    private role: DeviceSocketRole,
    private callbacks: DeviceSocketCallbacks,
  ) {
    window.addEventListener("online", this.onOnline);
    this.connect();
  }

  check = () => {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (this.checkTimer) return true;
    this.checkTimer = setTimeout(() => socket.close(), 10_000);
    try {
      socket.send("ping");
    } catch {
      this.clearCheckTimer();
      socket.close();
      return false;
    }
    return true;
  };

  resume = () => {
    if (this.stopped || !navigator.onLine) return false;
    if (this.resumePendingConfirmation()) return true;
    const socket = this.socket;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) return this.check();
      return socket.readyState === 0;
    }
    if (Date.now() < this.rateLimitedUntil) return true;
    return this.reconnectNow();
  };

  close() {
    this.stopped = true;
    window.removeEventListener("online", this.onOnline);
    this.clearRetry();
    this.clearConfirmTimer();
    this.clearCheckTimer();
    this.confirming = false;
    this.pendingOutcome = undefined;
    this.confirmAttempts = 0;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private onOnline = () => {
    if (this.stopped) return;
    if (this.resumePendingConfirmation()) return;
    if (!this.socket) this.reconnectNow();
  };

  private clearRetry() {
    clearTimeout(this.retry);
    this.retry = undefined;
  }

  private clearConfirmTimer() {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
  }

  private clearCheckTimer() {
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  private reconnectNow() {
    if (this.stopped || !navigator.onLine || Date.now() < this.rateLimitedUntil) return false;
    this.clearRetry();
    this.delay = 1000;
    this.connect();
    return Boolean(this.socket);
  }

  private connect() {
    if (this.stopped || this.socket || this.retry || !navigator.onLine) return;
    const url = new URL("/api/devices/socket", location.origin);
    if (this.hasConnected) url.searchParams.set("reconnect", "1");
    this.hasConnected = true;
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = (this.socket = new WebSocket(url));
    let opened = false;
    socket.addEventListener("open", () => {
      if (this.stopped || this.socket !== socket) {
        socket.close();
        return;
      }
      opened = true;
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.stopped || this.socket !== socket) return;
      this.handleMessage(socket, data);
    });
    socket.addEventListener("close", (event) => this.disconnected(event, opened, socket));
    socket.addEventListener("error", () => socket.close());
  }

  private handleMessage(socket: WebSocket, data: unknown) {
    if (typeof data !== "string") {
      socket.close();
      return;
    }
    try {
      const message = vb.parse(deviceSocketMessageSchema, JSON.parse(data));
      this.dispatch(message);
    } catch {
      socket.close();
    }
  }

  private dispatch(message: DeviceSocketMessage) {
    if (message.type === "status") {
      this.clearCheckTimer();
      this.delay = 1000;
      this.handleStatus(message);
      return;
    }
    if (message.type === "devices") {
      if (this.role === "approved")
        this.callbacks.onDevicesChanged?.({ hasPending: message.hasPending, live: true });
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
      if (message.role === "approved")
        this.callbacks.onDevicesChanged?.({
          hasPending: Boolean(message.hasPending),
          live: false,
        });
      return;
    }
    if (message.role === "approved" || message.status === "approved") {
      this.triggerPendingOutcome("approved");
      return;
    }
    if (message.status === "rejected" || message.status === "revoked")
      this.triggerPendingOutcome(message.status);
  }

  private triggerPendingOutcome(status: DeviceApprovalOutcome) {
    if (this.stopped || this.role !== "pending") return;
    if (this.confirming || this.confirmTimer) return;
    this.pendingOutcome = status;
    this.confirmAttempts = 0;
    this.clearRetry();
    this.runPendingConfirmation(status);
  }

  private runPendingConfirmation(status: DeviceApprovalOutcome) {
    if (this.stopped || this.confirming) return;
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
    if (this.stopped) return;
    if (outcome === "pending") {
      this.pendingOutcome = undefined;
      this.confirmAttempts = 0;
      if (!this.socket && navigator.onLine) this.reconnectNow();
      return;
    }
    this.close();
  }

  private failPendingConfirmation(status: DeviceApprovalOutcome, error: unknown) {
    this.confirming = false;
    if (this.stopped) return;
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
    this.close();
    this.callbacks.onSessionExpired();
    return true;
  }

  private handleTerminalClose(code: number, reason: string) {
    if (code === 1008) return this.handlePolicyClose(reason);
    if (code === 1000 && reason === "APPROVED" && this.role === "pending") {
      this.triggerPendingOutcome("approved");
      return true;
    }
    return false;
  }

  private disconnected({ code, reason }: CloseEvent, opened: boolean, socket: WebSocket) {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.clearCheckTimer();
    if (this.stopped || this.handleTerminalClose(code, reason) || !navigator.onLine) return;
    if (this.confirming || this.confirmTimer || this.pendingOutcome) return;
    if (code === 1008 && reason === "RATE_LIMITED") {
      this.delay = 60_000;
      this.rateLimitedUntil = Date.now() + 60_000;
    }
    this.scheduleRetry(!opened);
  }

  private scheduleRetry(probeSession: boolean) {
    const wait = this.delay * (1 + Math.random() / 4);
    this.retry = setTimeout(() => {
      if (probeSession && navigator.onLine) {
        this.probeAndReconnect().catch(() => {});
        return;
      }
      this.retry = undefined;
      this.connect();
    }, wait);
    this.delay = Math.min(this.delay * 2, MAX_BACKOFF_MS);
  }

  private applyProbeSession(approved: boolean) {
    if (this.stopped) return;
    if (this.role === "pending" && approved) {
      this.triggerPendingOutcome("approved");
      return;
    }
    if (this.role === "approved" && !approved) {
      this.close();
      this.callbacks.onSessionExpired();
      return;
    }
    this.connect();
  }

  private handleProbeError(error: unknown) {
    if (this.stopped) return;
    if (error instanceof ApiError && error.status === 401) {
      if (
        this.role === "approved" &&
        isRecord(error.data) &&
        error.data.error === "DEVICE_REVOKED"
      ) {
        this.notifyRevoked();
        return;
      }
      this.close();
      this.callbacks.onSessionExpired();
      return;
    }
    if (navigator.onLine) this.scheduleRetry(true);
  }

  private async probeAndReconnect() {
    try {
      const me = await api.v1.me();
      this.retry = undefined;
      this.applyProbeSession(me.approved);
    } catch (error) {
      this.retry = undefined;
      this.handleProbeError(error);
    }
  }
}
