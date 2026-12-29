import {
  Dialog as AriakitDialog,
  DialogDismiss,
  DialogHeading,
  FocusTrapRegion,
} from "@ariakit/react";
import { type ComponentProps, useEffect, useState } from "react";
import { formatByteSize, sanitizeDownloadName } from "@/application/attachments/attachment-file";
import { type AttachmentInspection } from "@/application/attachments/vault-attachments.client";
import {
  attachmentPdfUrl,
  errorMessage,
  inspectAttachment,
  releaseAttachmentUrl,
  report,
} from "@/application/vault.client";
import { type AttachmentPreviewState } from "@/ui/editor/editor-attachment-queue.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/editor-media-preview.module.css";

type PreviewPayload = Exclude<AttachmentPreviewState, { kind: "closed" }>;
type PdfPreviewState =
  | { status: "loading" }
  | { status: "ready"; info: AttachmentInspection }
  | { status: "error"; message: string };

function PreviewHeading({ children, ...props }: ComponentProps<"h2">) {
  return <h2 {...props}>{children}</h2>;
}

function resolveFinalFocus(target: HTMLElement | null | undefined): HTMLElement | undefined {
  return target && target.isConnected ? target : undefined;
}

function useInspectedPdf(url: string) {
  const [state, setState] = useState<PdfPreviewState>({ status: "loading" });

  useEffect(() => {
    let active = true;
    let ownedDownloadUrl: string | undefined;
    const load = async () => {
      try {
        const info = await inspectAttachment(url);
        if (!active) {
          releaseAttachmentUrl(info.downloadUrl);
          return;
        }
        ownedDownloadUrl = info.downloadUrl;
        setState({ status: "ready", info });
      } catch (error) {
        if (active) setState({ status: "error", message: errorMessage(error) });
      }
    };
    load().catch(() => {});
    return () => {
      active = false;
      if (ownedDownloadUrl) releaseAttachmentUrl(ownedDownloadUrl);
    };
  }, [url]);

  return state;
}

function usePdfViewerOpener(url: string) {
  const [openingViewer, setOpeningViewer] = useState(false);
  const [viewerUrls] = useState(() => new Set<string>());

  useEffect(
    () => () => {
      for (const viewerUrl of viewerUrls) releaseAttachmentUrl(viewerUrl);
      viewerUrls.clear();
    },
    [viewerUrls],
  );

  const openInTab = () => {
    if (openingViewer) return;
    setOpeningViewer(true);
    const runOpen = async () => {
      try {
        const pdfUrl = await attachmentPdfUrl(url);
        viewerUrls.add(pdfUrl);
        window.open(pdfUrl, "_blank", "noopener,noreferrer");
      } catch (error) {
        report(error);
      } finally {
        setOpeningViewer(false);
      }
    };
    runOpen().catch(() => {});
  };

  return { openingViewer, openInTab };
}

function formatPdfFormatLabel(info: AttachmentInspection): string {
  if (info.format.kind !== "pdf") {
    return "PDF形式として確認できませんでした（ダウンロードのみ利用可能）";
  }
  return info.format.pdfVersion
    ? `PDF ${info.format.pdfVersion}（ヘッダー検証済み）`
    : "PDF（ヘッダー検証済み）";
}

function PdfPreviewContent({
  state,
  safeName,
  caption,
  openingViewer,
  onOpenInTab,
  onRetry,
}: {
  state: PdfPreviewState;
  safeName: string;
  caption: string;
  openingViewer: boolean;
  onOpenInTab: () => void;
  onRetry: () => void;
}) {
  if (state.status === "loading") {
    return <output className={styles.previewNotice}>PDFを復号して確認しています…</output>;
  }
  if (state.status === "error") {
    return (
      <div className={styles.previewErrorBox} role="alert">
        <p>{state.message}</p>
        <button type="button" className={styles.previewRetryBtn} onClick={onRetry}>
          再試行
        </button>
      </div>
    );
  }
  const { info } = state;
  const isVerifiedPdf = info.format.kind === "pdf";
  return (
    <>
      <dl className={styles.pdfMetaList}>
        <dt>形式</dt>
        <dd>{formatPdfFormatLabel(info)}</dd>
        <dt>サイズ</dt>
        <dd>{formatByteSize(info.size)}</dd>
        <dt>保存状態</dt>
        <dd>
          {info.synced
            ? "この端末に保存済み（同期済み）"
            : "この端末に保存済み（未同期・再接続後に同期）"}
        </dd>
      </dl>
      {caption ? <p className={styles.previewCaption}>{caption}</p> : null}
      <div className={styles.pdfActions}>
        <a href={info.downloadUrl} download={safeName} className={styles.pdfPrimaryAction}>
          <Icon name="download" size={16} />
          ダウンロード
        </a>
        {isVerifiedPdf ? (
          <button
            type="button"
            className={styles.pdfSecondaryAction}
            disabled={openingViewer}
            onClick={onOpenInTab}
          >
            <Icon name="externalLink" size={16} />
            別タブでPDFを表示
          </button>
        ) : null}
      </div>
      <p className={styles.pdfSecurityNote}>
        セキュリティ保護のためページ内埋め込み表示は無効です。外部通信は行わず、端末内で復号したファイルのみを開きます。
      </p>
    </>
  );
}

function PdfPreviewDialogInner({
  preview,
  onClose,
  onRetry,
}: {
  preview: PreviewPayload;
  onClose: () => void;
  onRetry: () => void;
}) {
  const state = useInspectedPdf(preview.url);
  const { openingViewer, openInTab } = usePdfViewerOpener(preview.url);
  const safeName = sanitizeDownloadName(preview.name, "document.pdf");

  return (
    <AriakitDialog
      open
      modal
      aria-modal="true"
      portal={false}
      finalFocus={resolveFinalFocus(preview.returnFocusTo)}
      onClose={onClose}
      backdrop={<div className={styles.previewBackdrop} />}
      className={styles.pdfPreviewDialog}
      data-testid="pdf-preview-dialog"
    >
      <FocusTrapRegion enabled>
        <div className={styles.previewHeader}>
          <DialogHeading className={styles.previewTitle} render={<PreviewHeading />}>
            {preview.name}
          </DialogHeading>
          <DialogDismiss render={<IconButton name="close" label="閉じる" size="row" />} />
        </div>
        <div className={styles.pdfPreviewBody}>
          <PdfPreviewContent
            state={state}
            safeName={safeName}
            caption={preview.caption}
            openingViewer={openingViewer}
            onOpenInTab={openInTab}
            onRetry={onRetry}
          />
        </div>
      </FocusTrapRegion>
    </AriakitDialog>
  );
}

function useRetryCounter() {
  const [tick, setTick] = useState(0);
  const retry = () => setTick((value) => value + 1);
  return { tick, retry };
}

/** Safe local PDF verification, metadata inspection, download, and explicit new-tab viewer dialog. */
export function PdfPreviewDialog({
  preview,
  onClose,
}: {
  preview: PreviewPayload;
  onClose: () => void;
}) {
  const { tick, retry } = useRetryCounter();
  return <PdfPreviewDialogInner key={tick} preview={preview} onClose={onClose} onRetry={retry} />;
}
