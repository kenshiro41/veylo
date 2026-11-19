import { type VaultRuntime, db, useVault } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { ApiError } from "@veylo/api-client";
import { VaultSocket } from "./page-socket.client";
const set = useVault.setState;
const unavailableInvitation =
  "この招待は無効、期限切れ、または使用済みです。新しい招待リンクを受け取ってください";
const apiErrorMessages = new Map<unknown, string>([
  ["LAST_APPROVED_DEVICE", "最後の承認済み端末は失効できません。先に別の端末を承認してください"],
  ["INVITATION_EXPIRED", unavailableInvitation],
  ["INVITATION_UNAVAILABLE", unavailableInvitation],
  ["WORKSPACE_READ_ONLY", "このワークスペースは閲覧のみです"],
]);
export class VaultCore {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  assertNotLocked = (epoch: number) => {
    if (epoch !== this.runtime.lockGeneration) throw new Error("保管庫はロックされています");
  };
  isOpenGeneration = (epoch: number) => {
    return epoch === this.runtime.generation && useVault.getState().phase === "open";
  };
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
    this.report(error);
  };
  assertSaved = () => {
    if (this.runtime.dirtyPages.size)
      throw new Error("この端末に保存できていない変更があります。保存を再試行してください");
  };
  pageDocument = (id: string) => {
    const page = this.runtime.pageDocuments.get(id);
    if (!page) throw new Error("ページが見つかりません");
    return page;
  };
  watchVault = () => {
    const state = useVault.getState();
    if (!state.cloud || !state.approved || state.phase !== "open" || !state.workspaceId) return;
    const workspaceId = state.workspaces.find((w) => w.id === state.workspaceId && w.access)?.id;
    const connection = new VaultSocket(
      {
        changed: (cursor) => {
          this.actions().syncHint(cursor, workspaceId).catch(this.actions().reportSyncFailure);
        },
        status: (status) => {
          this.actions().syncStatus(status, workspaceId).catch(this.actions().reportSyncFailure);
        },
        failed: this.report,
        accessChanged: () =>
          this.actions().syncInBackground({ work: { workspaces: true, pull: true } }),
      },
      workspaceId,
    );
    this.runtime.socket = connection;
    const fallback = setTimeout(() => {
      if (this.runtime.socket === connection && navigator.onLine) this.actions().pollSync();
    }, 2000);
    return () => {
      clearTimeout(fallback);
      connection.close();
      if (this.runtime.socket === connection) this.runtime.socket = undefined;
    };
  };
  clearPages = (closeConnection = true) => {
    if (closeConnection) {
      this.runtime.socket?.close();
      this.runtime.socket = undefined;
    }
    for (const page of this.runtime.pageDocuments.values()) page.doc.destroy();
    this.runtime.pageDocuments.clear();
    for (const url of this.runtime.attachmentUrls) URL.revokeObjectURL(url);
    this.runtime.attachmentUrls.clear();
    this.runtime.dirtyPages.clear();
    set({ unsaved: 0, saveFailed: false });
  };
  acquireEditor = async (epoch = this.runtime.lockGeneration) => {
    this.assertNotLocked(epoch);
    const browser: Partial<Pick<Navigator, "locks">> = navigator;
    const locks = browser.locks;
    if (this.runtime.releaseEditorLock || !locks) return;
    await new Promise<void>((candidateResolve, candidateReject) => {
      locks
        .request("veylo-editor", { ifAvailable: true }, async (lock) => {
          if (epoch !== this.runtime.lockGeneration) {
            candidateReject(new Error("保管庫はロックされています"));
            return;
          }
          if (!lock) {
            candidateReject(
              new Error("別のタブで保管庫が開いています。先にそのタブをロックしてください"),
            );
            return;
          }
          await new Promise<void>((release) => {
            this.runtime.releaseEditorLock = release;
            candidateResolve();
          });
        })
        .catch(candidateReject);
    });
  };
  releaseEditor = () => {
    this.runtime.releaseEditorLock?.();
    this.runtime.releaseEditorLock = undefined;
  };
  personalVault = () => useVault.getState().bundle?.vaults.find((v) => v.kind === "notes");
  notesVault = () => {
    const state = useVault.getState();
    const workspace = state.workspaces.find((w) => w.id === state.workspaceId && w.access);
    return workspace
      ? { id: workspace.id, keyVersion: workspace.keyVersion ?? 1, kind: "notes" as const }
      : this.personalVault();
  };
  pendingCount = () => db.queue.count();
  conflictCount = () =>
    db.conflicts.filter((c) => c.local.vaultId === this.notesVault()?.id).count();
  report = (e: unknown) => {
    if (e instanceof ApiError && e.status === 401) this.actions().clearCloudSession();
    set({ error: this.errorMessage(e) });
  };
  errorMessage = (error: unknown) => {
    if (!(error instanceof ApiError))
      return error instanceof Error ? error.message : "処理に失敗しました";
    const code =
      error.data && typeof error.data === "object" && "error" in error.data
        ? error.data.error
        : undefined;
    const message = apiErrorMessages.get(code);
    if (message) return message;
    if (error.status === 401) return "同期にはパスキーでログインしてください";
    if (error.status === 403) return "端末承認またはパスキーでの再認証が必要です";
    return `サーバーとの処理に失敗しました (${error.status})`;
  };
}
