import * as vb from "valibot";
import { api, ApiError } from "@veylo/api-client";
import {
  type Mutation,
  pageSocketMessageSchema,
  type SyncEvent,
  type SyncStatus,
  type Saved,
  type StreamPage,
  type StreamUpdate,
  navigationEvent,
} from "@veylo/shared";

type SocketMessage = ReturnType<typeof pageSocketMessageSchema.parse>;
type History = StreamPage;
type Update = StreamUpdate;
type Pending<T> = {
  resolve: (result: T) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class VaultSocket {
  private socket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private checkTimer?: ReturnType<typeof setTimeout>;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private delay = 1000;
  private rateLimitedUntil = 0;
  private upgradeFailures = 0;
  private checked = false;
  private hasConnected = false;
  selective = false;
  private pending = new Map<string, Pending<SyncEvent | Saved>>();
  private reads = new Map<string, Pending<History>>();
  private selection = 0;
  constructor(
    private callbacks: {
      changed: (cursor: number) => void;
      update?: (event: Update) => void;
      status: (state: SyncStatus) => void;
      failed: (error: unknown) => void;
      accessChanged: () => void;
      fallback?: () => void;
    },
    private workspaceId?: string,
  ) {
    window.addEventListener("online", this.onOnline);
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
      try {
        socket.send("ping");
      } catch {
        clearTimeout(this.checkTimer);
        this.checkTimer = undefined;
        socket.close();
        return false;
      }
    }
    return true;
  };
  resume = () => {
    if (this.stopped || !navigator.onLine) return false;
    const socket = this.socket;
    if (socket) {
      if (socket.readyState === WebSocket.OPEN) return this.check();
      if (socket.readyState === 0) {
        this.armFallback();
        return true;
      }
      return false;
    }
    if (Date.now() < this.rateLimitedUntil) return true;
    return this.reconnectNow();
  };
  private onOnline = () => {
    if (!this.socket) this.reconnectNow();
  };
  private reconnectNow() {
    if (this.stopped || !navigator.onLine || Date.now() < this.rateLimitedUntil) return false;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.delay = 1000;
    this.upgradeFailures = 0;
    this.connect();
    return Boolean(this.socket);
  }
  private armFallback() {
    if (this.stopped || this.fallbackTimer || !this.callbacks.fallback) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (!this.stopped && !this.ready && navigator.onLine) this.callbacks.fallback?.();
    }, 2000);
  }
  private clearFallback() {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }
  private clearSocketTimers() {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.clearFallback();
  }
  private receive(data: unknown) {
    if (typeof data !== "string") return this.invalidResponse();
    const message = vb.parse(pageSocketMessageSchema, JSON.parse(data));
    switch (message.type) {
      case "status":
        this.receiveStatus(message);
        return;
      case "sync":
        this.callbacks.changed(message.cursor);
        return;
      case "error":
        this.receiveError(message);
        return;
      case "ack":
        this.receiveAck(message);
        return;
      case "saved":
        this.receiveSaved(message);
        return;
      case "update":
        this.receiveUpdate(message);
        return;
      case "history":
        this.receiveHistory(message);
        return;
      case "event":
        return this.invalidResponse();
    }
  }
  private receiveHistory(message: Extract<SocketMessage, { type: "history" }>) {
    this.finish(this.reads, message.id)?.resolve(message.history);
  }
  private receiveStatus(status: SyncStatus) {
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.clearFallback();
    this.checked = true;
    this.upgradeFailures = 0;
    this.selective = status.selective === true;
    this.delay = 1000;
    this.callbacks.status(status);
  }
  private receiveUpdate(message: Update) {
    this.selective = true;
    this.callbacks.update?.(message);
  }
  private receiveSaved(message: Saved) {
    this.selective = true;
    this.finish(this.pending, message.mutationId)?.resolve(message);
  }
  private invalidResponse(): never {
    throw new Error("WebSocket の応答が不正です");
  }
  private receiveError(message: Extract<SocketMessage, { type: "error" }>) {
    const error = new ApiError(message.status, message.data);
    if (message.mutationId) this.finish(this.pending, message.mutationId)?.reject(error);
    else if (message.readId) this.finish(this.reads, message.readId)?.reject(error);
    else throw error;
  }
  private receiveAck(message: Extract<SocketMessage, { type: "ack" }>) {
    const pending = this.finish(this.pending, message.mutationId);
    if (!pending) return;
    pending.resolve(message.event);
    if (message.previous !== undefined)
      this.callbacks.update?.({
        type: "update",
        event: navigationEvent(message.event),
        previous: message.previous,
      });
  }
  private connect = () => {
    if (this.stopped || this.socket || this.retry || !navigator.onLine) return;
    const url = new URL("/api/sync/socket", location.origin);
    url.searchParams.set("notify", "selective");
    if (this.workspaceId) url.searchParams.set("workspace", this.workspaceId);
    if (this.hasConnected) url.searchParams.set("reconnect", "1");
    this.hasConnected = true;
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = (this.socket = new WebSocket(url));
    this.armFallback();
    let opened = false;
    socket.addEventListener("open", () => {
      if (this.stopped || this.socket !== socket) {
        socket.close();
        return;
      }
      opened = true;
      this.upgradeFailures = 0;
      clearInterval(this.heartbeat);
      this.check();
      this.heartbeat = setInterval(this.check, 60000);
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.stopped || this.socket !== socket) return;
      try {
        this.receive(data);
      } catch (error) {
        this.callbacks.failed(error);
        socket.close();
      }
    });
    socket.addEventListener("close", (event) => this.disconnected(event, opened, socket));
    socket.addEventListener("error", () => socket.close());
  };
  private handleTerminalClose(code: number, reason: string) {
    if (code === 1008 && reason === "SESSION_EXPIRED") {
      this.close();
      this.callbacks.failed(new ApiError(401, {}));
      return true;
    }
    if (code === 4004) {
      this.close();
      this.callbacks.accessChanged();
      return true;
    }
    return false;
  }
  private recordCloseBackoff(code: number, reason: string, opened: boolean) {
    if (code === 1008 && reason === "RATE_LIMITED") {
      this.delay = 60000;
      this.rateLimitedUntil = Date.now() + 60000;
    }
    this.upgradeFailures = opened ? 0 : this.upgradeFailures + 1;
    if (!opened && this.upgradeFailures >= 2) this.callbacks.fallback?.();
  }
  private disconnected({ code, reason }: CloseEvent, opened: boolean, socket: WebSocket) {
    if (this.socket !== socket) return;
    this.socket = undefined;
    this.checked = false;
    this.clearSocketTimers();
    this.rejectPending("WebSocket が切断されました");
    if (this.stopped || this.handleTerminalClose(code, reason) || !navigator.onLine) return;
    this.recordCloseBackoff(code, reason, opened);
    const mode = code === 4003 ? "turnstile" : !opened ? "session" : "none";
    this.scheduleRetry(mode);
  }
  private async verifyReconnect(mode: "session" | "turnstile") {
    if (mode === "turnstile") {
      await api.v1.turnstile.status();
      return true;
    }
    const session = await api.v1.me();
    if (this.stopped) return false;
    if (session.approved) return true;
    this.close();
    this.callbacks.failed(new ApiError(403, { error: "DEVICE_APPROVAL_REQUIRED" }));
    return false;
  }
  private async verifyAndReconnect(mode: "session" | "turnstile") {
    try {
      const ok = await this.verifyReconnect(mode);
      this.retry = undefined;
      if (ok && !this.stopped) this.connect();
    } catch (error) {
      this.retry = undefined;
      if (this.stopped) return;
      if (error instanceof ApiError && error.status === 401) {
        this.close();
        this.callbacks.failed(error);
        return;
      }
      this.callbacks.failed(error);
      if (navigator.onLine) this.scheduleRetry(mode);
    }
  }
  private scheduleRetry(mode: "none" | "session" | "turnstile") {
    const delay = this.delay * (1 + Math.random() / 4);
    this.retry = setTimeout(() => {
      if (mode !== "none" && navigator.onLine) {
        this.verifyAndReconnect(mode).catch(this.callbacks.failed);
        return;
      }
      this.retry = undefined;
      this.connect();
    }, delay);
    this.delay = Math.min(this.delay * 2, 30000);
  }
  private finish<T>(pending: Map<string, Pending<T>>, id: string) {
    const entry = pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(id);
    }
    return entry;
  }
  private rejectPending(message: string) {
    for (const id of this.pending.keys())
      this.finish(this.pending, id)?.reject(new TypeError(message));
    for (const id of this.reads.keys()) this.finish(this.reads, id)?.reject(new TypeError(message));
  }
  push = async (mutation: Mutation) => {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return api.v1.sync.push(mutation);
    const reply = await this.send(socket, this.pending, mutation.id, mutation);
    if ("item" in reply) return reply;
    const { cursor, version, mutationId, previous } = reply;
    const event = { cursor, version, mutationId, item: mutation.item };
    if (previous !== undefined && version === mutation.baseVersion + 1)
      this.callbacks.update?.({ type: "update", event: navigationEvent(event), previous });
    return event;
  };
  read = async (cursor: number, pageId?: string | null, subscribe = false) => {
    const target = pageId === "" ? null : pageId;
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      if (target === null) return { events: [], cursor, more: false };
      return api.v1.sync.stream({
        cursor,
        stream: target ?? "navigation",
        workspaceId: this.workspaceId,
      });
    }
    const id = crypto.randomUUID();
    return this.send(socket, this.reads, id, {
      type: "read",
      id,
      cursor,
      pageId: target,
      selection: subscribe ? ++this.selection : undefined,
    });
  };
  private send<T>(
    socket: WebSocket,
    pending: Map<string, Pending<T>>,
    id: string,
    message: object,
  ) {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(pending, id)?.reject(new TypeError("WebSocket の同期がタイムアウトしました"));
        socket.close();
      }, 10000);
      pending.set(id, { resolve, reject, timer });
      try {
        socket.send(JSON.stringify(message));
      } catch (error) {
        this.finish(pending, id)?.reject(error);
      }
    });
  }
  close() {
    this.stopped = true;
    window.removeEventListener("online", this.onOnline);
    clearTimeout(this.retry);
    this.retry = undefined;
    this.clearSocketTimers();
    this.rejectPending("保管庫の接続を閉じました");
    this.socket?.close();
  }
}
