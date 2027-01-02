import * as v from "valibot";
import { deviceScopeChanged } from "@/application/account/session-changes.client";
import {
  ManagedSocket,
  type ManagedSocketCloseContext,
  type ManagedSocketReconnectAction,
  type ManagedSocketVerifyOutcome,
} from "@/application/managed-socket.client";
import { api, ApiError } from "@veylo/api-client";
import {
  PQ_REVIEW,
  PQ_SUITE,
  type Session,
  type Mutation,
  pageSocketMessageSchema,
  type SyncEvent,
  type SyncStatus,
  type Saved,
  type StreamPage,
  type StreamUpdate,
  type AwarenessMessage,
  type AwarenessRequest,
  navigationEvent,
} from "@veylo/shared";

type SocketMessage = v.InferOutput<typeof pageSocketMessageSchema>;
type History = StreamPage;
type Update = StreamUpdate;
type Pending<T> = {
  resolve: (result: T) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class VaultSocket {
  private connection: ManagedSocket;
  private fallbackTimer?: ReturnType<typeof setTimeout>;
  private upgradeFailures = 0;
  private checked = false;
  selective = false;
  private pending = new Map<string, Pending<SyncEvent | Saved>>();
  private reads = new Map<string, Pending<History>>();
  private selection = 0;

  constructor(
    private callbacks: {
      session: Session;
      changed: (cursor: number) => void;
      update?: (event: Update) => void;
      awareness?: (message: AwarenessMessage) => void;
      subscribed?: (pageId: string | null) => void;
      status: (state: SyncStatus) => void;
      failed: (error: unknown) => void;
      accessChanged: () => void;
      fallback?: () => void;
    },
    private workspaceId?: string,
  ) {
    this.connection = new ManagedSocket({
      path: "/api/sync/socket",
      params: { notify: "selective", workspace: workspaceId },
      pingOnOpen: true,
      heartbeatMs: 60_000,
      onConnecting: () => this.armFallback(),
      onOpen: () => {
        this.upgradeFailures = 0;
      },
      onMessage: (data, socket) => this.handleMessage(data, socket),
      onClose: (context) => this.handleClose(context),
      onBeforeReconnectNow: () => {
        this.upgradeFailures = 0;
      },
    });
    this.connection.start();
  }

  get ready() {
    return this.checked && this.connection.socket?.readyState === WebSocket.OPEN;
  }

  check = () => this.connection.check();

  resume = () => this.connection.resume();

  private armFallback() {
    if (this.connection.isStopped || this.fallbackTimer || !this.callbacks.fallback) return;
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = undefined;
      if (!this.connection.isStopped && !this.ready && navigator.onLine) {
        this.callbacks.fallback?.();
      }
    }, 2000);
  }

  private clearFallback() {
    clearTimeout(this.fallbackTimer);
    this.fallbackTimer = undefined;
  }

  private handleMessage(data: unknown, socket: WebSocket) {
    try {
      this.receive(data);
    } catch (error) {
      this.callbacks.failed(error);
      socket.close();
    }
  }

  private receive(data: unknown) {
    if (typeof data !== "string") return this.invalidResponse();
    const message = v.parse(pageSocketMessageSchema, JSON.parse(data));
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
      case "awareness":
        this.callbacks.awareness?.(message);
        return;
      case "event":
        return this.invalidResponse();
    }
  }

  private receiveHistory(message: Extract<SocketMessage, { type: "history" }>) {
    this.finish(this.reads, message.id)?.resolve(message.history);
  }

  private receiveStatus(status: SyncStatus) {
    this.connection.markAlive();
    this.clearFallback();
    this.checked = true;
    this.upgradeFailures = 0;
    this.selective = status.selective === true;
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
    if (message.previous !== undefined) {
      this.callbacks.update?.({
        type: "update",
        event: navigationEvent(message.event),
        previous: message.previous,
      });
    }
  }

  private recordUpgradeFailure(opened: boolean) {
    this.upgradeFailures = opened ? 0 : this.upgradeFailures + 1;
    if (!opened && this.upgradeFailures >= 2) this.callbacks.fallback?.();
  }

  private resolveReconnectAction(code: number, opened: boolean): ManagedSocketReconnectAction {
    if (code === 4003) return { verify: () => this.verifyReconnect("turnstile") };
    if (!opened) return { verify: () => this.verifyReconnect("session") };
    return "reconnect";
  }

  private handleClose({
    code,
    reason,
    opened,
  }: ManagedSocketCloseContext): ManagedSocketReconnectAction {
    this.checked = false;
    this.clearFallback();
    this.rejectPending("WebSocket が切断されました");
    if (this.connection.isStopped) return "stop";
    if (code === 4004) {
      if (navigator.onLine) this.callbacks.accessChanged();
      return { required: true, verify: () => this.verifyReconnect("workspace") };
    }
    if (code === 1008 && reason === "SESSION_EXPIRED") {
      return { required: true, verify: () => this.verifyReconnect("session") };
    }
    if (!navigator.onLine) return "stop";
    this.recordUpgradeFailure(opened);
    return this.resolveReconnectAction(code, opened);
  }

  private applyReconnectError(error: unknown): ManagedSocketVerifyOutcome {
    if (error instanceof ApiError && error.status === 401) {
      this.close();
      this.callbacks.failed(error);
      return "stop";
    }
    this.callbacks.failed(error);
    return "retry";
  }

  private async verifyReconnect(
    mode: "session" | "turnstile" | "workspace",
  ): Promise<() => ManagedSocketVerifyOutcome> {
    try {
      if (mode === "turnstile") {
        await api.v1.turnstile.status();
        return () => "connect";
      }
      const session = await api.v1.me();
      if (deviceScopeChanged(this.callbacks.session, session)) {
        return () => this.applyReconnectError(new ApiError(401, { error: "SESSION_CHANGED" }));
      }
      if (
        mode === "workspace" &&
        session.approved &&
        !(await api.v1.workspaces.list()).some((entry) => entry.id === this.workspaceId)
      ) {
        return () => {
          // An offline close cannot refresh the active workspace. Reconcile it
          // after the mandatory probe, even though this socket will not reopen.
          this.close();
          this.callbacks.accessChanged();
          return "stop";
        };
      }
      return () => {
        if (session.approved) return "connect";
        this.close();
        this.callbacks.failed(new ApiError(403, { error: "DEVICE_APPROVAL_REQUIRED" }));
        return "stop";
      };
    } catch (error) {
      return () => this.applyReconnectError(error);
    }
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
    for (const id of this.pending.keys()) {
      this.finish(this.pending, id)?.reject(new TypeError(message));
    }
    for (const id of this.reads.keys()) this.finish(this.reads, id)?.reject(new TypeError(message));
  }

  push = async (mutation: Mutation) => {
    const socket = this.connection.socket;
    if (socket?.readyState !== WebSocket.OPEN) return api.v1.sync.push(mutation);
    const reply = await this.send(
      socket,
      this.pending,
      mutation.id,
      PQ_REVIEW ? { suite: PQ_SUITE, mutation } : mutation,
    );
    if ("item" in reply) return reply;
    const { cursor, version, mutationId, previous } = reply;
    const event = { cursor, version, mutationId, item: mutation.item };
    if (previous !== undefined && version === mutation.baseVersion + 1) {
      this.callbacks.update?.({ type: "update", event: navigationEvent(event), previous });
    }
    return event;
  };

  read = async (cursor: number, pageId?: string | null, subscribe = false) => {
    const target = pageId === "" ? null : pageId;
    const socket = this.connection.socket;
    if (socket?.readyState !== WebSocket.OPEN) {
      if (target === null) return { events: [], cursor, more: false };
      return api.v1.sync.stream({
        cursor,
        stream: target ?? "navigation",
        workspaceId: this.workspaceId,
      });
    }
    const id = crypto.randomUUID();
    const selection = subscribe ? ++this.selection : undefined;
    const history = await this.send(socket, this.reads, id, {
      type: "read",
      id,
      cursor,
      pageId: target,
      selection,
    });
    if (selection !== undefined && selection === this.selection) {
      this.callbacks.subscribed?.(target ?? null);
    }
    return history;
  };

  sendAwareness = (message: AwarenessRequest): boolean => {
    const socket = this.connection.socket;
    if (!this.ready || socket?.readyState !== WebSocket.OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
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
    this.clearFallback();
    this.rejectPending("保管庫の接続を閉じました");
    this.connection.close();
  }
}
