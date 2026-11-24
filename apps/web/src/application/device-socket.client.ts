import { api, ApiError } from "@veylo/api-client";
import { type DeviceSocketMessage, deviceSocketMessageSchema } from "@veylo/shared";

export type DeviceSocketRole = "approved" | "pending";
export type DeviceApprovalOutcome = "approved" | "rejected" | "revoked";

export type DeviceSocketCallbacks = {
  onDevicesChanged?: (event: { hasPending: boolean; live: boolean }) => void;
  onApprovalOutcome?: (status: DeviceApprovalOutcome) => void;
  onSessionExpired: () => void;
};

export class DeviceSocket {
  private socket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private checkTimer?: ReturnType<typeof setTimeout>;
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
    clearTimeout(this.retry);
    this.retry = undefined;
    this.clearCheckTimer();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }

  private onOnline = () => {
    if (!this.socket) this.reconnectNow();
  };

  private clearCheckTimer() {
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  private reconnectNow() {
    if (this.stopped || !navigator.onLine || Date.now() < this.rateLimitedUntil) return false;
    clearTimeout(this.retry);
    this.retry = undefined;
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
      const message = deviceSocketMessageSchema.parse(JSON.parse(data));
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
    if (this.role === "pending") this.finishPendingOutcome(message.status);
  }

  private handleStatus(message: Extract<DeviceSocketMessage, { type: "status" }>) {
    if (this.role === "approved") {
      if (message.role === "approved")
        this.callbacks.onDevicesChanged?.({
          hasPending: Boolean(message.hasPending),
          live: false,
        });
      return;
    }
    if (message.role === "approved" || message.status === "approved") {
      this.finishPendingOutcome("approved");
      return;
    }
    if (message.status === "rejected" || message.status === "revoked")
      this.finishPendingOutcome(message.status);
  }

  private finishPendingOutcome(status: DeviceApprovalOutcome) {
    this.close();
    this.callbacks.onApprovalOutcome?.(status);
  }

  private handleTerminalClose(code: number, reason: string) {
    if (code === 1008 && reason === "SESSION_EXPIRED") {
      this.close();
      this.callbacks.onSessionExpired();
      return true;
    }
    if (code === 1000 && reason === "APPROVED" && this.role === "pending") {
      this.close();
      return true;
    }
    return false;
  }

  private disconnected({ code, reason }: CloseEvent, opened: boolean, socket: WebSocket) {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.clearCheckTimer();
    if (this.stopped || this.handleTerminalClose(code, reason) || !navigator.onLine) return;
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
    this.delay = Math.min(this.delay * 2, 30_000);
  }

  private applyProbeSession(approved: boolean) {
    if (this.stopped) return;
    if (this.role === "pending" && approved) {
      this.finishPendingOutcome("approved");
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
