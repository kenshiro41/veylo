import * as v from "valibot";
import { confirmReportedUnauthorized } from "@/application/account/session-failure.client";
import { DeviceSocket } from "@/application/devices/device-socket.client";
import {
  type EditorLockLease,
  EditorLockManager,
} from "@/application/lifecycle/editor-lock.client";
import { reportFrontendException } from "@/application/observability/error-tracking.client";
import { VaultSocket } from "@/application/sync/page-socket.client";
import { type VaultActions } from "@/application/vault-actions.client";
import {
  type LifecycleTransition,
  type TransitionKeyGuard,
  type VaultRuntime,
  useVault,
} from "@/application/vault-state.client";
import { ApiError, isApiErrorCode } from "@veylo/api-client";
import { type Session, idSchema } from "@veylo/shared";
const set = useVault.setState;
const validSelectedId = (selected: string | null) =>
  selected && v.safeParse(idSchema, selected).success ? selected : null;
export const DEVICE_REVOKED_NOTICE =
  "この端末は失効されたため保管庫をロックしました。同期するにはパスキーでログインして再承認してください。";
export const isDeviceRevokedError = (e: unknown) => isApiErrorCode(e, "DEVICE_REVOKED", 401);
export const isReauthRequiredError = (e: unknown) => isApiErrorCode(e, "REAUTH_REQUIRED", 403);
const unavailableInvitation =
  "この招待は無効、期限切れ、または使用済みです。新しい招待リンクを受け取ってください";
const apiErrorMessages = new Map<string, string>([
  ["LAST_APPROVED_DEVICE", "最後の承認済み端末は失効できません。先に別の端末を承認してください"],
  ["DEVICE_REVOKED", DEVICE_REVOKED_NOTICE],
  ["INVITATION_EXPIRED", unavailableInvitation],
  ["INVITATION_UNAVAILABLE", unavailableInvitation],
  ["WORKSPACE_READ_ONLY", "このワークスペースは閲覧のみです"],
  ["DEVICE_APPROVAL_REQUIRED", "別の承認済み端末でこの端末を承認してください"],
  ["REAUTH_REQUIRED", "パスキーで認証し直してから操作を再試行してください"],
  [
    "PASSKEY_INVALID",
    "パスキーを確認できませんでした。このアカウントのパスキーで再試行してください",
  ],
  ["CHALLENGE_MISSING", "パスキーの認証を最初からやり直してください"],
  ["CHALLENGE_EXPIRED", "パスキーの認証期限が切れました。もう一度お試しください"],
  ["AUTH_RETRY", "パスキーの認証を完了できませんでした。もう一度お試しください"],
  [
    "ACCOUNT_MISMATCH",
    "別のアカウントのパスキーが選択されました。この保管庫のパスキーを選び直すか、ログアウトして別アカウントに切り替えてください",
  ],
  ["SESSION_CHANGED", "セッションの状態が変わりました。もう一度パスキーで認証してください"],
  ["PASSKEY_EXISTS", "登録済みのパスキーです。別の認証器を選んでください"],
  ["PASSKEY_WRAP_MISMATCH", "パスキーの登録と保管庫の鍵が一致しません。もう一度設定してください"],
  [
    "PASSKEY_REVOKE_CONFLICT",
    "失効できませんでした。保管庫を開けるパスキーを1つ以上残してください",
  ],
  ["ACCOUNT_EXISTS", "この保管庫は登録済みです。パスキーでログインしてください"],
  ["KEY_CONFLICT", "別の端末で鍵が更新されました。同期してから再試行してください"],
  ["CLIENT_UPDATE_REQUIRED", "アプリを再読み込みしてから操作をやり直してください"],
  [
    "DEVICE_KEY_MISMATCH",
    "端末の暗号鍵または確認コードを確認できませんでした。操作をやり直してください",
  ],
  ["DEVICE_APPROVAL_CONFLICT", "この端末の承認状態が変更されました。最新の状態を確認してください"],
  [
    "RECOVERY_NOT_CONFIGURED",
    "このアカウントには復旧用認証鍵が登録されていません。承認済み端末でこの端末を承認してください",
  ],
  ["RECOVERY_KEY_INVALID", "復旧キーが正しくありません。43文字の復旧キーを確認してください"],
  [
    "GRANT_NOT_FOUND",
    "鍵共有データが見つかりません。承認済み端末で端末承認を行うか、復旧キーで解除してください",
  ],
  [
    "DEVICE_SWITCH_RETRY",
    "別アカウントへの切り替えを検出しました。もう一度パスキーを選択してください",
  ],
]);
const browserErrorMessages = new Map([
  ["NotAllowedError", "パスキーの確認が完了しませんでした。パスキーを選び直して再試行してください"],
  [
    "OperationError",
    "暗号化データを開けませんでした。パスキー、復旧キー、またはバックアップファイルを確認してください",
  ],
]);
function browserErrorMessage(error: unknown) {
  if (error instanceof DOMException) return browserErrorMessages.get(error.name) ?? error.message;
  if (error instanceof Error && error.cause instanceof DOMException) {
    return browserErrorMessages.get(error.cause.name) ?? error.message;
  }
}
const validationMessages = new Set([
  "タグ名は40文字以内で入力してください。",
  "タグは1ページにつき20個まで登録できます。不要なタグを削除してから追加してください。",
  "ページが大きすぎます。複数のページに分けてください。",
  "名前を入力してください",
  "名前は100文字以内にしてください",
]);
export class VaultCore {
  private editorLock: EditorLockManager;
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {
    this.editorLock = new EditorLockManager(runtime, this.assertNotLocked);
  }
  assertNotLocked = (epoch: number) => {
    if (epoch !== this.runtime.lockGeneration) throw new Error("保管庫はロックされています");
  };
  isOpenGeneration = (epoch: number) =>
    epoch === this.runtime.generation && useVault.getState().phase === "open";
  assertOpenGeneration = (epoch: number) => {
    if (!this.isOpenGeneration(epoch)) throw new Error("保管庫はロックされています");
  };
  markPageDirty = (id: string) => {
    const sequence = ++this.runtime.editSequence;
    this.runtime.dirtyPages.set(id, sequence);
    set({ unsaved: this.runtime.dirtyPages.size });
    return sequence;
  };
  savedPage = (id: string, sequence: number) => {
    if (this.runtime.dirtyPages.get(id) === sequence) this.runtime.dirtyPages.delete(id);
    set({
      unsaved: this.runtime.dirtyPages.size,
      ...(this.runtime.dirtyPages.size === 0 ? { saveFailed: false } : {}),
    });
  };
  failedSave = (error: unknown) => {
    set({ saveFailed: true });
    reportFrontendException(error, { category: "indexeddb", operation: "idb_save" });
    this.report(error);
  };
  assertSaved = () => {
    if (this.runtime.dirtyPages.size) {
      throw new Error("この端末に保存できていない変更があります。保存を再試行してください");
    }
  };
  hasPageDocument = (id: string) => this.runtime.pageDocuments.has(id);
  pageDocument = (id: string) => {
    const page = this.runtime.pageDocuments.get(id);
    if (!page) throw new Error("ページが見つかりません");
    this.runtime.pageDocuments.delete(id);
    this.runtime.pageDocuments.set(id, page);
    return page;
  };
  private createVaultSocket(session: Session, vaultId: string, workspaceId?: string) {
    const connection = new VaultSocket(
      {
        session,
        changed: (cursor) => {
          if (this.runtime.socket !== connection) return;
          this.actions().syncHint(cursor, workspaceId).catch(this.actions().reportSyncFailure);
        },
        status: (status) => {
          if (this.runtime.socket !== connection) return;
          this.actions()
            .syncStatus(status, vaultId, workspaceId)
            .catch(this.actions().reportSyncFailure);
        },
        update: (update) => {
          if (this.runtime.socket === connection) this.actions().syncUpdate(update, vaultId);
        },
        failed: (error) => {
          if (this.runtime.socket === connection) this.report(error);
        },
        accessChanged: () => {
          if (this.runtime.socket === connection) {
            this.actions().syncInBackground({ work: { workspaces: true, pull: true } });
          }
        },
        fallback: () => {
          if (this.runtime.socket === connection && navigator.onLine) this.actions().pollSync();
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
        this.actions().syncSelection();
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
    const workspaceId = state.workspaces.find((w) => w.id === state.workspaceId && w.access)?.id;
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
      this.actions().clearCloudSession(
        "この端末の承認リクエストは拒否されたか、無効になりました。もう一度ログインしてください。",
      );
      return;
    }
    const suppress = this.runtime.ignoringDeviceExpiry;
    this.actions().clearCloudSession();
    if (!suppress) set({ error: "同期にはパスキーでログインしてください" });
  }

  private handleDeviceRevoked(role: "approved" | "pending", connection: DeviceSocket) {
    if (this.runtime.deviceSocket !== connection) return;
    if (role === "pending") {
      this.actions()
        .handlePendingApprovalOutcome("revoked")
        .catch(this.actions().reportSyncFailure);
      return;
    }
    if (this.runtime.ignoringDeviceExpiry) {
      this.runtime.selfRevokedPending = true;
      return;
    }
    this.actions().lockRevokedDevice(true).catch(reportFrontendException);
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
          ? this.actions().handlePendingApprovalOutcome(status)
          : undefined,
      onApprovalFailure: (error) => {
        if (this.runtime.deviceSocket === connection) this.actions().reportSyncFailure(error);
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
  clearPages = (closeConnection = true) => {
    if (closeConnection) {
      this.runtime.stopWatching?.();
      this.runtime.socket?.close();
      this.runtime.stopWatching = this.runtime.socket = undefined;
    }
    for (const page of this.runtime.pageDocuments.values()) page.doc.destroy();
    this.runtime.pageDocuments.clear();
    this.runtime.loadedPages.clear();
    this.runtime.loadedNavigation.clear();
    this.runtime.displayedItems.clear();
    this.runtime.pageSearchIndex.clear();
    this.runtime.loadedVaultId = null;
    this.runtime.loadedGeneration = -1;
    this.runtime.loadedAccountGeneration = -1;
    for (const url of this.runtime.attachmentUrls) this.runtime.releaseAttachmentUrl(url);
    this.runtime.dirtyPages.clear();
    set({ unsaved: 0, saveFailed: false, uncachedPages: new Set() });
  };
  private trackLocking = (task: Promise<void>): Promise<void> => {
    const tracked = task.finally(() => {
      if (this.runtime.locking === tracked) this.runtime.locking = undefined;
    });
    this.runtime.locking = tracked;
    return tracked;
  };
  runLifecycleTransition = async <T>(
    epoch: number,
    work: (t: { advanceEpoch: (next: number) => void; signal: AbortSignal }) => Promise<T>,
    keyGuard?: TransitionKeyGuard,
  ): Promise<T> => {
    while (
      this.runtime.locking ||
      this.runtime.hasPendingWrites ||
      this.runtime.transition?.epoch === epoch
    ) {
      if (this.runtime.locking) await this.runtime.locking.catch(() => {});
      else if (this.runtime.hasPendingWrites) await this.runtime.drainStorageWork();
      else await this.runtime.transition?.done.catch(() => {});
    }
    this.assertNotLocked(epoch);
    const abort = new AbortController();
    const tracker: LifecycleTransition = { epoch, keyGuard, done: Promise.resolve(), abort };
    const task = work({
      advanceEpoch: (next) => {
        tracker.epoch = next;
      },
      signal: abort.signal,
    });
    tracker.done = (async () => {
      try {
        await task;
      } catch {}
    })();
    this.runtime.transition = tracker;
    try {
      return await task;
    } finally {
      if (this.runtime.transition === tracker) this.runtime.transition = undefined;
    }
  };
  runTeardown = (work: () => Promise<void> | void): Promise<void> => {
    if (this.runtime.transition && this.runtime.transition.epoch !== this.runtime.lockGeneration) {
      this.runtime.transition.abort.abort();
    }
    const prior = this.runtime.locking;
    if (!prior && !this.runtime.hasPendingWrites) {
      const result = work();
      return result ? this.trackLocking(result) : Promise.resolve();
    }
    const execute = async () => {
      if (this.runtime.hasPendingWrites) await this.runtime.drainStorageWork();
      await work();
    };
    return this.trackLocking(prior ? prior.catch(() => {}).then(execute) : execute());
  };
  acquireEditor = (epoch = this.runtime.lockGeneration) => this.editorLock.acquire(epoch);
  holdsEditorLock = (lease: EditorLockLease | null) => this.editorLock.holdsOwner(lease);
  retainEditor = (epoch: number) => this.editorLock.retain(epoch);
  releaseEditor = (owner?: symbol) => this.editorLock.release(owner);
  personalVault = () => useVault.getState().bundle?.vaults.find((vault) => vault.kind === "notes");
  notesVault = () => {
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId && w.access);
    return workspace
      ? { id: workspace.id, keyVersion: workspace.keyVersion ?? 1, kind: "notes" as const }
      : this.personalVault();
  };
  pendingCount = () =>
    this.runtime.store ? this.runtime.store.pendingCount() : Promise.resolve(0);
  conflictCount = () => {
    const vaultId = this.notesVault()?.id;
    if (!this.runtime.store || !vaultId) return Promise.resolve(0);
    return this.runtime.store.conflictCountByVault(vaultId);
  };
  report = (e: unknown, options?: { notify?: boolean }) => {
    if (isDeviceRevokedError(e)) {
      reportFrontendException(e);
      if (useVault.getState().session) {
        this.actions().lockRevokedDevice(true).catch(reportFrontendException);
      }
      return;
    }
    reportFrontendException(e);
    const session = useVault.getState().session;
    if (e instanceof ApiError && e.status === 401 && session) {
      confirmReportedUnauthorized(
        this.runtime,
        this.actions(),
        session,
        options?.notify !== false,
      ).catch(reportFrontendException);
      return;
    }
    if (options?.notify !== false) set({ error: this.errorMessage(e) });
  };
  errorMessage = (error: unknown) => {
    if (error instanceof v.ValiError) {
      return validationMessages.has(error.message) ? error.message : "入力データの形式が不正です";
    }
    if (!(error instanceof ApiError)) {
      return (
        browserErrorMessage(error) ??
        (error instanceof Error ? error.message : "処理に失敗しました")
      );
    }
    const message = error.code ? apiErrorMessages.get(error.code) : undefined;
    if (message) return message;
    if (error.status === 401) return "同期にはパスキーでログインしてください";
    if (error.status === 403) return "端末承認またはパスキーでの再認証が必要です";
    return `サーバーとの処理に失敗しました (${error.status})`;
  };
}
