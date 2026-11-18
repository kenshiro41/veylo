import {
  type Mutation,
  pageSocketMessageSchema,
  type SyncEvent,
  type SyncStatus,
} from "@veylo/shared";
import { api, ApiError, request } from "@veylo/api-client";

export class VaultSocket {
  private socket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private delay = 1000;
  private checked = false;
  private pending = new Map<
    string,
    {
      resolve: (event: SyncEvent) => void;
      reject: (error: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(
    private callbacks: {
      changed: (cursor: number) => void;
      status: (state: SyncStatus) => void;
      failed: (error: unknown) => void;
      accessChanged: () => void;
    },
    private workspaceId?: string,
  ) {
    window.addEventListener("online", this.connect);
    this.connect();
  }
  get ready() {
    return this.checked && this.socket?.readyState === WebSocket.OPEN;
  }
  check = () => {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (!this.checkTimer) {
      this.checkTimer = setTimeout(() => socket.close(), 10000);
      socket.send("ping");
    }
    return true;
  };
  private receive(data: unknown) {
    if (typeof data !== "string") throw new Error("WebSocket の応答が不正です");
    const message = pageSocketMessageSchema.parse(JSON.parse(data));
    switch (message.type) {
      case "status":
        clearTimeout(this.checkTimer);
        this.checkTimer = undefined;
        this.checked = true;
        this.delay = 1000;
        this.callbacks.status(message);
        return;
      case "sync":
        this.callbacks.changed(message.cursor);
        return;
      case "error":
        if (message.mutationId)
          this.finish(message.mutationId)?.reject(new ApiError(message.status, message.data));
        else throw new ApiError(message.status, message.data);
        return;
      case "ack":
        this.finish(message.mutationId)?.resolve(message.event);
        return;
      case "event":
        throw new Error("WebSocket の応答が不正です");
    }
  }
  private connect = () => {
    if (this.stopped || this.socket || this.retry || !navigator.onLine) return;
    const url = new URL("/api/sync/socket", location.origin);
    if (this.workspaceId) url.searchParams.set("workspace", this.workspaceId);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = (this.socket = new WebSocket(url));
    let opened = false;
    socket.addEventListener("open", () => {
      if (this.stopped) {
        socket.close();
        return;
      }
      opened = true;
      this.check();
      this.heartbeat = setInterval(this.check, 60000);
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.stopped) return;
      try {
        this.receive(data);
      } catch (error) {
        this.callbacks.failed(error);
        socket.close();
      }
    });
    socket.addEventListener("close", (event) => this.disconnected(event, opened));
    socket.addEventListener("error", () => socket.close());
  };
  private disconnected({ code, reason }: CloseEvent, opened: boolean) {
    this.socket = undefined;
    this.checked = false;
    clearInterval(this.heartbeat);
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.rejectPending("WebSocket が切断されました");
    if (this.stopped) return;
    if (code === 1008 && reason === "SESSION_EXPIRED") {
      this.close();
      this.callbacks.failed(new ApiError(401, {}));
      return;
    }
    if (code === 4004) {
      this.close();
      this.callbacks.accessChanged();
      return;
    }
    if (!navigator.onLine) return;
    if (code === 1008 && reason === "RATE_LIMITED") this.delay = 60000;
    this.scheduleRetry(!opened || code === 4003);
  }
  private scheduleRetry(verify: boolean) {
    const delay = this.delay * (1 + Math.random() / 4);
    this.retry = setTimeout(() => {
      if (verify && navigator.onLine) {
        request("/turnstile/status")
          .catch(this.callbacks.failed)
          .finally(() => {
            this.retry = undefined;
            this.connect();
          })
          .catch(this.callbacks.failed);
        return;
      }
      this.retry = undefined;
      this.connect();
    }, delay);
    this.delay = Math.min(this.delay * 2, 30000);
  }
  private finish(id: string) {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    return entry;
  }
  private rejectPending(message: string) {
    for (const id of this.pending.keys()) this.finish(id)?.reject(new TypeError(message));
  }
  push = (mutation: Mutation) => {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return api.push(mutation);
    return new Promise<SyncEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(mutation.id)?.reject(new TypeError("WebSocket の同期がタイムアウトしました"));
        socket.close();
      }, 10000);
      this.pending.set(mutation.id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify(mutation));
      } catch (error) {
        this.finish(mutation.id)?.reject(error);
      }
    });
  };
  close() {
    this.stopped = true;
    window.removeEventListener("online", this.connect);
    clearTimeout(this.retry);
    clearTimeout(this.checkTimer);
    clearInterval(this.heartbeat);
    this.rejectPending("保管庫の接続を閉じました");
    this.socket?.close();
  }
}
