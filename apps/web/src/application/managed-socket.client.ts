import { SESSION_ROTATED, withSessionProbe } from "@/application/account/session-changes.client";

const INITIAL_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30_000;
const RATE_LIMIT_DELAY_MS = 60_000;
const PING_TIMEOUT_MS = 10_000;

export type ManagedSocketCloseContext = {
  code: number;
  reason: string;
  opened: boolean;
};

export type ManagedSocketVerifyOutcome = "connect" | "retry" | "stop";

/**
 * Performs side-effect-free async reconnection verification and returns an
 * applier invoked only if the retry generation is still active after await.
 */
export type ManagedSocketReconnectVerifier = () => Promise<() => ManagedSocketVerifyOutcome>;

export type ManagedSocketReconnectAction =
  | "reconnect"
  | "stop"
  | { verify: ManagedSocketReconnectVerifier; required?: boolean };

type ManagedSocketOptions = {
  path: string;
  params?: Record<string, string | undefined>;
  pingOnOpen?: boolean;
  heartbeatMs?: number;
  onConnecting?: () => void;
  onOpen?: (socket: WebSocket) => void;
  onMessage: (data: unknown, socket: WebSocket) => void;
  onClose?: (context: ManagedSocketCloseContext) => ManagedSocketReconnectAction | void;
  onOnline?: () => boolean | void;
  onBeforeReconnectNow?: () => void;
};

export class ManagedSocket {
  private currentSocket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private retryGeneration = 0;
  private requiredProbe?: ManagedSocketReconnectVerifier;
  private heartbeat?: ReturnType<typeof setInterval>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private delay = INITIAL_BACKOFF_MS;
  private rateLimitedUntil = 0;
  private hasConnected = false;

  constructor(private options: ManagedSocketOptions) {}

  get socket() {
    return this.currentSocket;
  }

  get isStopped() {
    return this.stopped;
  }

  start() {
    if (this.stopped) return;
    window.addEventListener("online", this.onOnline);
    window.addEventListener(SESSION_ROTATED, this.onRotation);
    this.connect();
  }

  check = () => {
    const socket = this.currentSocket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (this.checkTimer) return true;
    this.checkTimer = setTimeout(() => socket.close(), PING_TIMEOUT_MS);
    try {
      socket.send("ping");
    } catch {
      this.clearCheckTimer();
      socket.close();
      return false;
    }
    return true;
  };

  markAlive() {
    this.clearCheckTimer();
    this.delay = INITIAL_BACKOFF_MS;
  }

  resume = () => {
    if (this.stopped || !navigator.onLine) return false;
    const socket = this.currentSocket;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) return this.check();
      if (socket.readyState === 0) {
        this.options.onConnecting?.();
        return true;
      }
      return false;
    }
    if (Date.now() < this.rateLimitedUntil) return true;
    return this.reconnectNow();
  };

  reconnectNow() {
    if (this.stopped || !navigator.onLine || Date.now() < this.rateLimitedUntil) return false;
    if (this.requiredProbe) {
      if (!this.retry) this.scheduleRetry(this.requiredProbe);
      return true;
    }
    this.cancelRetry();
    this.delay = INITIAL_BACKOFF_MS;
    this.options.onBeforeReconnectNow?.();
    this.connect();
    return Boolean(this.currentSocket);
  }

  cancelRetry() {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryGeneration++;
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener(SESSION_ROTATED, this.onRotation);
    this.cancelRetry();
    this.clearSocketTimers();
    const socket = this.currentSocket;
    this.currentSocket = undefined;
    socket?.close();
  }

  private onRotation = () => this.currentSocket?.close();

  private onOnline = () => {
    if (this.stopped) return;
    if (this.options.onOnline?.()) return;
    if (!this.currentSocket) this.reconnectNow();
  };

  private clearCheckTimer() {
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  private clearSocketTimers() {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.clearCheckTimer();
  }

  private buildUrl() {
    const url = new URL(this.options.path, location.origin);
    if (this.options.params) {
      for (const [key, value] of Object.entries(this.options.params)) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
    }
    if (this.hasConnected) url.searchParams.set("reconnect", "1");
    this.hasConnected = true;
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return url;
  }

  private connect() {
    if (this.stopped || this.currentSocket || this.retry || !navigator.onLine) return;
    const socket = (this.currentSocket = new WebSocket(this.buildUrl()));
    this.options.onConnecting?.();
    let opened = false;
    socket.addEventListener("open", () => {
      if (this.stopped || this.currentSocket !== socket) {
        socket.close();
        return;
      }
      opened = true;
      this.options.onOpen?.(socket);
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
      if (this.options.pingOnOpen) this.check();
      if (this.options.heartbeatMs !== undefined) {
        this.heartbeat = setInterval(this.check, this.options.heartbeatMs);
      }
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.stopped || this.currentSocket !== socket) return;
      this.options.onMessage(data, socket);
    });
    socket.addEventListener("close", (event) => this.disconnected(event, opened, socket));
    socket.addEventListener("error", () => socket.close());
  }

  private disconnected(event: CloseEvent, opened: boolean, socket: WebSocket) {
    if (this.currentSocket !== socket) return;
    this.currentSocket = undefined;
    this.clearSocketTimers();
    const action = this.options.onClose?.({
      code: event.code,
      reason: event.reason,
      opened,
    });
    const probe = typeof action === "object" ? action : undefined;
    if (probe?.required) this.requiredProbe = probe.verify;
    if (this.stopped || action === "stop" || !navigator.onLine) return;
    this.retryAfterClose(event, probe?.verify);
  }

  private retryAfterClose(event: CloseEvent, verify?: ManagedSocketReconnectVerifier) {
    if (event.code === 1008 && event.reason === "RATE_LIMITED") {
      this.delay = RATE_LIMIT_DELAY_MS;
      this.rateLimitedUntil = Date.now() + RATE_LIMIT_DELAY_MS;
    }
    this.scheduleRetry(verify);
  }

  private scheduleRetry(verify?: ManagedSocketReconnectVerifier) {
    const attempt = ++this.retryGeneration;
    const wait = this.delay * (1 + Math.random() / 4);
    this.retry = setTimeout(() => {
      if (this.stopped || attempt !== this.retryGeneration) return;
      if (verify && navigator.onLine) {
        this.verifyAndReconnect(attempt, verify).catch(() => {});
        return;
      }
      this.retry = undefined;
      if (!this.requiredProbe) this.connect();
    }, wait);
    this.delay = Math.min(this.delay * 2, MAX_BACKOFF_MS);
  }

  private async verifyAndReconnect(attempt: number, verify: ManagedSocketReconnectVerifier) {
    let apply: () => ManagedSocketVerifyOutcome;
    try {
      apply = await withSessionProbe("socket", async () => {
        if (this.stopped || attempt !== this.retryGeneration) return () => "stop" as const;
        return verify();
      });
    } catch {
      apply = () => "retry";
    }
    if (this.stopped || attempt !== this.retryGeneration) return;
    this.retry = undefined;
    const outcome = apply();
    if (attempt !== this.retryGeneration) return;
    if (outcome === "connect") {
      this.requiredProbe = undefined;
      this.connect();
      return;
    }
    if (outcome === "retry" && navigator.onLine) this.scheduleRetry(verify);
  }
}
