import {
  Dialog as AriakitDialog,
  DialogDismiss,
  DialogHeading,
  FocusTrapRegion,
} from "@ariakit/react";
import { useBlockNoteEditor, useEditorDOMElement } from "@blocknote/react";
import {
  type ComponentProps,
  type CSSProperties,
  type KeyboardEvent,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { sanitizeDownloadName } from "@/application/attachments/attachment-file";
import {
  type AttachmentDownloadEventDetail,
  type AttachmentPreviewEventDetail,
  DOWNLOAD_ATTACHMENT_EVENT,
  OPEN_ATTACHMENT_PREVIEW_EVENT,
  resolveImageAlt,
} from "@/application/pages/editor-attachment-blocks.client";
import {
  attachmentUrl,
  errorMessage,
  releaseAttachmentUrl,
  useVault,
} from "@/application/vault.client";
import {
  abortAndClearAttachments,
  type AttachmentPreviewState,
  closeAttachmentPreview,
  getEditorAttachmentSnapshot,
  openAttachmentPreview,
  subscribeEditorAttachments,
} from "@/ui/editor/editor-attachment-queue.client";
import { useAttachmentDownloader } from "@/ui/editor/editor-attachment-toolbar.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { PdfPreviewDialog } from "@/ui/editor/editor-pdf-preview.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { isRecord } from "@veylo/shared";
import styles from "@/ui/editor/editor-media-preview.module.css";

const ZOOM_STEPS = [100, 150, 200, 300, 400] as const;
const ZOOM_STYLES: Record<number, CSSProperties | undefined> = {
  100: undefined,
  150: { width: "150%", maxWidth: "none", maxHeight: "none" },
  200: { width: "200%", maxWidth: "none", maxHeight: "none" },
  300: { width: "300%", maxWidth: "none", maxHeight: "none" },
  400: { width: "400%", maxWidth: "none", maxHeight: "none" },
};

type PreviewPayload = Exclude<AttachmentPreviewState, { kind: "closed" }>;
type ImagePreviewState =
  | { status: "loading" }
  | { status: "ready"; blobUrl: string }
  | { status: "error"; message: string };

function PreviewHeading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

function resolveFinalFocus(target: HTMLElement | null | undefined): HTMLElement | undefined {
  return target && target.isConnected ? target : undefined;
}

function isPreviewDetail(value: unknown): value is AttachmentPreviewEventDetail {
  if (!isRecord(value)) return false;
  return (
    typeof value.blockId === "string" &&
    (value.kind === "image" || value.kind === "pdf") &&
    typeof value.url === "string" &&
    typeof value.name === "string" &&
    typeof value.caption === "string" &&
    (value.alt === undefined || typeof value.alt === "string")
  );
}

function isDownloadDetail(value: unknown): value is AttachmentDownloadEventDetail {
  if (!isRecord(value)) return false;
  return (
    typeof value.blockId === "string" &&
    typeof value.url === "string" &&
    typeof value.name === "string"
  );
}

function useResolvedImagePreview(url: string) {
  const [state, setState] = useState<ImagePreviewState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    let ownedUrl: string | undefined;
    const load = async () => {
      try {
        const resolved = await attachmentUrl(url);
        if (!active) {
          releaseAttachmentUrl(resolved);
          return;
        }
        ownedUrl = resolved;
        setState({ status: "ready", blobUrl: resolved });
      } catch (error) {
        if (active) setState({ status: "error", message: errorMessage(error) });
      }
    };
    load().catch(() => {});
    return () => {
      active = false;
      if (ownedUrl) releaseAttachmentUrl(ownedUrl);
    };
  }, [url]);

  return state;
}

function useImageZoomControls() {
  const [zoomIndex, setZoomIndex] = useState(0);
  const zoomOut = () => setZoomIndex((index) => Math.max(0, index - 1));
  const zoomIn = () => setZoomIndex((index) => Math.min(ZOOM_STEPS.length - 1, index + 1));
  const resetZoom = () => setZoomIndex(0);
  const toggleDoubleZoom = () => setZoomIndex((index) => (index === 0 ? 2 : 0));
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomIn();
    } else if (event.key === "-") {
      event.preventDefault();
      zoomOut();
    } else if (event.key === "0") {
      event.preventDefault();
      resetZoom();
    }
  };
  return {
    zoomIndex,
    zoom: ZOOM_STEPS[zoomIndex] ?? 100,
    zoomOut,
    zoomIn,
    resetZoom,
    toggleDoubleZoom,
    handleKeyDown,
  };
}

function ImagePreviewStage({
  state,
  alt,
  zoom,
  onToggleZoom,
  onRetry,
}: {
  state: ImagePreviewState;
  alt: string;
  zoom: number;
  onToggleZoom: () => void;
  onRetry: () => void;
}) {
  return (
    <div className={styles.imagePreviewStage} data-zoom={zoom}>
      {state.status === "loading" ? (
        <output className={styles.previewNotice}>画像を復号しています…</output>
      ) : state.status === "error" ? (
        <div className={styles.previewErrorBox} role="alert">
          <p>{state.message}</p>
          <button type="button" className={styles.previewRetryBtn} onClick={onRetry}>
            再試行
          </button>
        </div>
      ) : (
        <button
          type="button"
          className={styles.imagePreviewZoomBtn}
          aria-label={zoom === 100 ? "画像を200%に拡大" : "画像を100%に戻す"}
          onClick={onToggleZoom}
        >
          <img
            src={state.blobUrl}
            alt={alt}
            className={styles.imagePreviewMedia}
            style={ZOOM_STYLES[zoom]}
          />
        </button>
      )}
    </div>
  );
}

function ImagePreviewDialogInner({
  preview,
  onClose,
  onRetry,
}: {
  preview: PreviewPayload;
  onClose: () => void;
  onRetry: () => void;
}) {
  const state = useResolvedImagePreview(preview.url);
  const { zoomIndex, zoom, zoomOut, zoomIn, resetZoom, toggleDoubleZoom, handleKeyDown } =
    useImageZoomControls();
  const safeName = sanitizeDownloadName(preview.name, "image");

  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={false}
      finalFocus={resolveFinalFocus(preview.returnFocusTo)}
      onClose={onClose}
      onKeyDown={handleKeyDown}
      backdrop={<div className={styles.previewBackdrop} />}
      className={styles.imagePreviewDialog}
      data-testid="image-preview-dialog"
    >
      <FocusTrapRegion enabled>
        <div className={styles.previewHeader}>
          <DialogHeading className={styles.previewTitle} render={<PreviewHeading />}>
            {preview.name}
          </DialogHeading>
          <div className={styles.previewControls}>
            <IconButton
              name="zoomOut"
              label="縮小"
              size="row"
              disabled={zoomIndex === 0}
              onClick={zoomOut}
            />
            <button
              type="button"
              className={styles.previewZoomReset}
              aria-label={`倍率 ${zoom}%（リセット）`}
              onClick={resetZoom}
            >
              {zoom}%
            </button>
            <IconButton
              name="zoomIn"
              label="拡大"
              size="row"
              disabled={zoomIndex === ZOOM_STEPS.length - 1}
              onClick={zoomIn}
            />
            {state.status === "ready" ? (
              <a
                href={state.blobUrl}
                download={safeName}
                className={styles.previewDownloadLink}
                aria-label="画像をダウンロード"
              >
                <Icon name="download" size={16} />
              </a>
            ) : null}
            <DialogDismiss render={<IconButton name="close" label="閉じる" size="row" />} />
          </div>
        </div>
        <ImagePreviewStage
          state={state}
          alt={resolveImageAlt(preview.alt, preview.name)}
          zoom={zoom}
          onToggleZoom={toggleDoubleZoom}
          onRetry={onRetry}
        />
        {preview.caption ? <p className={styles.previewCaption}>{preview.caption}</p> : null}
      </FocusTrapRegion>
    </AriakitDialog>
  );
}

function useRetryCounter() {
  const [tick, setTick] = useState(0);
  const retry = () => setTick((value) => value + 1);
  return { tick, retry };
}

function ImagePreviewDialog({
  preview,
  onClose,
}: {
  preview: PreviewPayload;
  onClose: () => void;
}) {
  const { tick, retry } = useRetryCounter();
  return <ImagePreviewDialogInner key={tick} preview={preview} onClose={onClose} onRetry={retry} />;
}

function useClosePreviewHandler(editor: VeyloEditor) {
  return () => closeAttachmentPreview(editor);
}

/** Editor-scoped controller listening to image/PDF preview & download events and enforcing lock cleanup. */
export function EditorAttachmentPreviewController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const editorDom = useEditorDOMElement();
  const phase = useVault((state) => state.phase);
  const download = useAttachmentDownloader();
  const handleClose = useClosePreviewHandler(editor);
  const subscribe = (listener: () => void) => subscribeEditorAttachments(editor, listener);
  const getSnapshot = () => getEditorAttachmentSnapshot(editor);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (phase !== "open") abortAndClearAttachments(editor);
  }, [editor, phase]);

  useEffect(() => {
    const dom = editorDom ?? editor.domElement;
    if (!dom) return;

    const onOpenPreview = (event: Event) => {
      if (!(event instanceof CustomEvent) || !isPreviewDetail(event.detail)) return;
      const detail = event.detail;
      openAttachmentPreview(editor, {
        kind: detail.kind,
        blockId: detail.blockId,
        url: detail.url,
        name: detail.name,
        caption: detail.caption,
        alt: detail.alt,
        returnFocusTo: detail.trigger,
      });
    };

    const onDownload = (event: Event) => {
      if (!(event instanceof CustomEvent) || !isDownloadDetail(event.detail)) return;
      download(event.detail.url, event.detail.name);
    };

    dom.addEventListener(OPEN_ATTACHMENT_PREVIEW_EVENT, onOpenPreview);
    dom.addEventListener(DOWNLOAD_ATTACHMENT_EVENT, onDownload);
    return () => {
      dom.removeEventListener(OPEN_ATTACHMENT_PREVIEW_EVENT, onOpenPreview);
      dom.removeEventListener(DOWNLOAD_ATTACHMENT_EVENT, onDownload);
    };
  }, [download, editor, editorDom]);

  if (snapshot.preview.kind === "image") {
    return (
      <ImagePreviewDialog
        key={`${snapshot.preview.blockId}:${snapshot.preview.url}`}
        preview={snapshot.preview}
        onClose={handleClose}
      />
    );
  }
  if (snapshot.preview.kind === "pdf") {
    return (
      <PdfPreviewDialog
        key={`${snapshot.preview.blockId}:${snapshot.preview.url}`}
        preview={snapshot.preview}
        onClose={handleClose}
      />
    );
  }
  return null;
}
