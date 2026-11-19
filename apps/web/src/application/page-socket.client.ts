import {
  type Mutation,
  pageSocketMessageSchema,
  type SyncEvent,
  type SyncStatus,
  type Saved,
  streamPageSchema,
  navigationEvent,
} from "@veylo/shared";
import { api, ApiError, request } from "@veylo/api-client";
import { type z } from "zod";

type History = z.infer<typeof streamPageSchema>;
type Update = Extract<z.infer<typeof pageSocketMessageSchema>, { type: "update" }>;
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
  private delay = 1000;
  private checked = false;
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
    if (typeof data !== "string") return this.invalidResponse();
    const message = pageSocketMessageSchema.parse(JSON.parse(data));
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
  private receiveHistory(
    message: Extract<z.infer<typeof pageSocketMessageSchema>, { type: "history" }>,
  ) {
    this.finish(this.reads, message.id)?.resolve(message.history);
  }
  private receiveStatus(status: SyncStatus) {
    clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
    this.checked = true;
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
  private receiveError(
    message: Extract<z.infer<typeof pageSocketMessageSchema>, { type: "error" }>,
  ) {
    const error = new ApiError(message.status, message.data);
    if (message.mutationId) this.finish(this.pending, message.mutationId)?.reject(error);
    else if (message.readId) this.finish(this.reads, message.readId)?.reject(error);
    else throw error;
  }
  private receiveAck(message: Extract<z.infer<typeof pageSocketMessageSchema>, { type: "ack" }>) {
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
    if (socket?.readyState !== WebSocket.OPEN) return api.push(mutation);
    const reply = await this.send(socket, this.pending, mutation.id, mutation);
    if ("item" in reply) return reply;
    const { cursor, version, mutationId, previous } = reply;
    const event = { cursor, version, mutationId, item: mutation.item };
    if (previous !== undefined && version === mutation.baseVersion + 1)
      this.callbacks.update?.({ type: "update", event: navigationEvent(event), previous });
    return event;
  };
  read = async (cursor: number, pageId?: string | null, subscribe = false) => {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      if (pageId === null) return { events: [], cursor, more: false };
      const query = new URLSearchParams({ cursor: String(cursor), stream: pageId ?? "navigation" });
      if (this.workspaceId) query.set("workspace", this.workspaceId);
      return streamPageSchema.parse(await request(`/sync?${query}`));
    }
    const id = crypto.randomUUID();
    return this.send(socket, this.reads, id, {
      type: "read",
      id,
      cursor,
      pageId,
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
    window.removeEventListener("online", this.connect);
    clearTimeout(this.retry);
    clearTimeout(this.checkTimer);
    clearInterval(this.heartbeat);
    this.rejectPending("保管庫の接続を閉じました");
    this.socket?.close();
  }
}
