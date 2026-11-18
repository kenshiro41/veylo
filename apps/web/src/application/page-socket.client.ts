import {
  type Mutation,
  requireValue,
  pageSocketMessageSchema,
  type SyncEvent,
} from "@veylo/shared";
import { api, ApiError, request } from "@veylo/api-client";
export class PageSocket {
  private socket?: WebSocket;
  private stopped = false;
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private delay = 1000;
  private pending = new Map<
    string,
    {
      resolve: (event: SyncEvent) => void;
      reject: (error: unknown) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(
    readonly pageId: string,
    private changed: (event?: SyncEvent) => void,
    private failed: (error: unknown) => void,
    private workspaceId?: string,
  ) {
    this.reconnect();
  }
  private isStopped() {
    return this.stopped;
  }
  private reconnect() {
    this.connect().catch(this.failed);
  }
  private receive(data: string) {
    const message = pageSocketMessageSchema.parse(JSON.parse(data));
    if (message.type === "error") {
      if (message.mutationId)
        this.finish(message.mutationId)?.reject(new ApiError(message.status, message.data));
      return;
    }
    if (message.type === "sync") {
      if (message.pageId !== this.pageId) throw new Error("WebSocket のページIDが一致しません");
      this.changed();
      return;
    }
    const event = message.event;
    if (event.item.id !== this.pageId) throw new Error("WebSocket のページIDが一致しません");
    if (message.type === "event") {
      this.changed(event);
      return;
    }
    if (message.mutationId !== event.mutationId) throw new Error("同期応答のIDが一致しません");
    this.finish(message.mutationId)?.resolve(event);
  }
  private async connect() {
    if (this.isStopped()) return;
    try {
      await request("/turnstile/status");
    } catch (error) {
      this.failed(error);
      if (!this.isStopped()) this.retry = setTimeout(() => this.reconnect(), 30000);
      return;
    }
    if (this.isStopped()) return;
    const url = new URL(`/api/pages/${this.pageId}/socket`, location.origin);
    url.searchParams.set("notify", "cursor");
    if (this.workspaceId) url.searchParams.set("workspace", this.workspaceId);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const socket = (this.socket = new WebSocket(url));
    let alive = true;
    socket.addEventListener("open", () => {
      if (this.isStopped()) {
        socket.close();
        return;
      }
      this.delay = 1000;
      this.changed();
      this.heartbeat = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!alive) {
          socket.close();
          return;
        }
        alive = false;
        socket.send("ping");
      }, 25000);
    });
    socket.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.isStopped()) return;
      alive = true;
      if (data === "pong") return;
      try {
        if (typeof data !== "string") throw new Error("WebSocket の応答が不正です");
        this.receive(data);
      } catch (error) {
        this.failed(error);
        socket.close();
      }
    });
    socket.addEventListener("close", ({ code, reason }) => {
      clearInterval(this.heartbeat);
      for (const id of this.pending.keys())
        this.finish(id)?.reject(new TypeError("WebSocket が切断されました"));
      if (code === 1008 && reason === "RATE_LIMITED") {
        // Wait for the server's 60-second rate-limit window before reconnecting.
        this.delay = 60000;
      } else if (code === 1008 && reason === "SESSION_EXPIRED") {
        this.stopped = true;
        this.failed(new ApiError(401, {}));
      }
      if (!this.isStopped()) {
        this.retry = setTimeout(() => this.reconnect(), this.delay);
        this.delay = Math.min(this.delay * 2, 30000);
      }
    });
    socket.addEventListener("error", () => socket.close());
  }
  private finish(id: string) {
    const entry = this.pending.get(id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
    }
    return entry;
  }
  push = (mutation: Mutation) => {
    const socket = this.socket;
    if (mutation.item.id !== this.pageId || socket?.readyState !== WebSocket.OPEN)
      return api.push(mutation);
    return new Promise<SyncEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(mutation.id)?.reject(new TypeError("WebSocket の同期がタイムアウトしました"));
        this.socket?.close();
      }, 10000);
      this.pending.set(mutation.id, { resolve, reject, timer });
      try {
        requireValue(socket).send(JSON.stringify(mutation));
      } catch (error) {
        this.finish(mutation.id)?.reject(error);
      }
    });
  };
  close() {
    this.stopped = true;
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    for (const id of this.pending.keys())
      this.finish(id)?.reject(new TypeError("ページを閉じました"));
    this.socket?.close();
  }
}
