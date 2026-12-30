import { useBlockNoteEditor } from "@blocknote/react";
import { useSyncExternalStore } from "react";
import {
  type AttachmentQueueItem,
  type AttachmentUploadStage,
  cancelAttachmentUploads,
  dismissAttachmentQueue,
  getEditorAttachmentSnapshot,
  retryAllFailedAttachments,
  retryAttachmentUpload,
  subscribeEditorAttachments,
} from "@/ui/editor/editor-attachment-queue.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-file-panel.module.css";

const STAGE_LABELS: Record<AttachmentUploadStage, string> = {
  queued: "待機中…",
  validating: "形式を確認しています…",
  converting: "画像を端末内で変換しています…",
  encrypting: "暗号化しています…",
  saving: "この端末に保存しています…",
};

function formatSummary(items: readonly AttachmentQueueItem[], running: boolean): string {
  const total = items.length;
  const doneCount = items.filter((item) => item.status === "done").length;
  const errorCount = items.filter((item) => item.status === "error").length;
  const cancelledCount = items.filter((item) => item.status === "cancelled").length;
  if (running) {
    const currentIndex = Math.min(total, doneCount + errorCount + 1);
    return `添付を処理中 (${currentIndex}/${total})`;
  }
  if (errorCount > 0 && doneCount > 0) {
    return `${doneCount}件を添付、${errorCount}件が失敗しました`;
  }
  if (errorCount > 0) return `${errorCount}件の添付に失敗しました`;
  if (cancelledCount > 0) return `添付をキャンセルしました（${doneCount}件完了）`;
  const offline = items.some((item) => item.offlineSaved);
  return offline
    ? `${doneCount}件をこの端末に保存しました（再接続後に同期）`
    : `${doneCount}件の添付を保存しました`;
}

function describeItemStatus(item: AttachmentQueueItem): string {
  if (item.status === "error") return item.error ?? "添付に失敗しました";
  if (item.status === "cancelled") return "キャンセルされました";
  if (item.status === "done") {
    if (item.notice) return item.notice;
    return item.offlineSaved ? "端末に保存済み（同期待ち）" : "保存済み";
  }
  return STAGE_LABELS[item.stage];
}

function useRetryHandler(onRetry: (itemId: string) => void, itemId: string) {
  return () => onRetry(itemId);
}

function QueueItemRow({
  item,
  onRetry,
}: {
  item: AttachmentQueueItem;
  onRetry: (itemId: string) => void;
}) {
  const handleRetry = useRetryHandler(onRetry, item.id);
  return (
    <li className={styles.attachmentStatusItem} data-status={item.status}>
      <div className={styles.attachmentStatusInfo}>
        <span className={styles.attachmentStatusName}>{item.name}</span>
        <span className={styles.attachmentStatusDetail}>{describeItemStatus(item)}</span>
      </div>
      {item.status === "error" && item.retryable ? (
        <button type="button" className={styles.attachmentStatusBtn} onClick={handleRetry}>
          再試行
        </button>
      ) : null}
    </li>
  );
}

/** Pure presentational view for attachment upload progress, retry, and offline notices. */
export function EditorAttachmentStatusBarView({
  items,
  running,
  onCancel,
  onRetry,
  onRetryAll,
  onDismiss,
}: {
  items: readonly AttachmentQueueItem[];
  running: boolean;
  onCancel: () => void;
  onRetry: (itemId: string) => void;
  onRetryAll: () => void;
  onDismiss: () => void;
}) {
  if (items.length === 0) return null;

  const hasErrors = items.some((item) => item.status === "error");
  const retryableErrors = items.filter((item) => item.status === "error" && item.retryable).length;
  const summary = formatSummary(items, running);

  return (
    <section
      className={styles.attachmentStatusBar}
      aria-label="添付の処理状況"
      data-testid="attachment-status-bar"
    >
      <div className={styles.attachmentStatusHeader}>
        <div
          className={styles.attachmentStatusTitle}
          role={hasErrors ? "alert" : "status"}
          aria-live={hasErrors ? "assertive" : "polite"}
        >
          {running ? <Icon name="loader" size={14} /> : null}
          <span>{summary}</span>
        </div>
        <div className={styles.attachmentStatusActions}>
          {running ? (
            <button type="button" className={styles.attachmentStatusBtn} onClick={onCancel}>
              キャンセル
            </button>
          ) : null}
          {!running && retryableErrors > 1 ? (
            <button type="button" className={styles.attachmentStatusBtn} onClick={onRetryAll}>
              すべて再試行
            </button>
          ) : null}
          {!running ? (
            <button
              type="button"
              className={styles.attachmentStatusBtn}
              onClick={onDismiss}
              aria-label="添付ステータスを閉じる"
            >
              閉じる
            </button>
          ) : null}
        </div>
      </div>
      <ul className={styles.attachmentStatusList}>
        {items.map((item) => (
          <QueueItemRow key={item.id} item={item} onRetry={onRetry} />
        ))}
      </ul>
    </section>
  );
}

function useStatusBarActions(editor: VeyloEditor) {
  const handleCancel = () => cancelAttachmentUploads(editor);
  const handleRetry = (itemId: string) => retryAttachmentUpload(editor, itemId);
  const handleRetryAll = () => retryAllFailedAttachments(editor);
  const handleDismiss = () => dismissAttachmentQueue(editor);
  return { handleCancel, handleRetry, handleRetryAll, handleDismiss };
}

/** Non-blocking attachment progress, cancel, retry, and offline-save status bar. */
export function EditorAttachmentStatusBar() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const subscribe = (listener: () => void) => subscribeEditorAttachments(editor, listener);
  const getSnapshot = () => getEditorAttachmentSnapshot(editor);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const { handleCancel, handleRetry, handleRetryAll, handleDismiss } = useStatusBarActions(editor);

  return (
    <EditorAttachmentStatusBarView
      items={snapshot.items}
      running={snapshot.running}
      onCancel={handleCancel}
      onRetry={handleRetry}
      onRetryAll={handleRetryAll}
      onDismiss={handleDismiss}
    />
  );
}
