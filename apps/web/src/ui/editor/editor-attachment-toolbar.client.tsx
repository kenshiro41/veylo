import { Menu, MenuButton, MenuItem, MenuProvider, ToolbarItem } from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import {
  preventFocusOnTap,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  usePortalElement,
} from "@blocknote/react";
import { type MouseEvent, useEffect, useState } from "react";
import {
  type AttachmentBlockType,
  isPdfFileName,
  isVeyloFileUrl,
  sanitizeDownloadName,
} from "@/application/attachments/attachment-file";
import { attachmentUrl, releaseAttachmentUrl, report } from "@/application/vault.client";
import { openAttachmentPreview } from "@/ui/editor/editor-attachment-queue.client";
import {
  type MediaWidthRatio,
  setMediaPreviewWidth,
} from "@/ui/editor/editor-block-actions.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { run } from "@/ui/hooks/use-async-action";
import { Icon } from "@/ui/primitives/icon";

const WIDTH_PRESETS: readonly { ratio: MediaWidthRatio; label: string }[] = [
  { ratio: 0.5, label: "小（50%）" },
  { ratio: 0.75, label: "中（75%）" },
  { ratio: 1, label: "全幅（100%）" },
];
const trailingCheckStyle = { marginInlineStart: "auto" } as const;

export type SelectedAttachmentBlock = {
  id: string;
  type: AttachmentBlockType;
  url: string;
  name: string;
  caption: string;
  alt?: string;
  previewWidth?: number;
};

/** Inspect the currently selected block if it is a single attachment block (`image`/`video`/`audio`/`file`). */
export function getSelectedAttachmentBlock(
  editor: VeyloEditor,
): SelectedAttachmentBlock | undefined {
  const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
  if (blocks.length !== 1) return;
  const block = blocks[0];
  if (
    block.type !== "image" &&
    block.type !== "video" &&
    block.type !== "audio" &&
    block.type !== "file"
  ) {
    return;
  }
  const previewWidth =
    "previewWidth" in block.props && typeof block.props.previewWidth === "number"
      ? block.props.previewWidth
      : undefined;
  const alt =
    block.type === "image" && "alt" in block.props && typeof block.props.alt === "string"
      ? block.props.alt
      : undefined;
  return {
    id: block.id,
    type: block.type,
    url: block.props.url,
    name: block.props.name,
    caption: block.props.caption,
    alt,
    previewWidth,
  };
}

type DownloadResources = {
  generation: number;
  downloads: Map<string, ReturnType<typeof setTimeout>>;
};

export function useAttachmentDownloader() {
  const [resources] = useState<DownloadResources>(() => ({
    generation: 0,
    downloads: new Map(),
  }));

  useEffect(
    () => () => {
      resources.generation += 1;
      for (const [url, timer] of resources.downloads) {
        clearTimeout(timer);
        releaseAttachmentUrl(url);
      }
      resources.downloads.clear();
    },
    [resources],
  );

  return (value: string, name: string) => {
    if (!isVeyloFileUrl(value)) {
      report(new Error("外部ファイルの自動読み込みは無効です"));
      return;
    }
    const epoch = resources.generation;
    run(async () => {
      const url = await attachmentUrl(value);
      if (epoch !== resources.generation) {
        releaseAttachmentUrl(url);
        return;
      }
      const link = document.createElement("a");
      link.href = url;
      link.download = sanitizeDownloadName(name, "attachment");
      link.click();
      resources.downloads.set(
        url,
        setTimeout(() => {
          releaseAttachmentUrl(url);
          resources.downloads.delete(url);
        }, 1000),
      );
    });
  };
}

function useFileDownloadHandler(
  download: (value: string, name: string) => void,
  url: string | undefined,
  name: string,
) {
  return () => {
    if (url) download(url, name || "添付ファイル");
  };
}

/** Toolbar download button using verified local Blob download and deterministic URL revocation. */
export function EditorFileDownloadButton() {
  const ui = useComponentsContext();
  const editor: VeyloEditor = useBlockNoteEditor();
  const download = useAttachmentDownloader();

  const block = useEditorState({
    editor,
    selector: () => getSelectedAttachmentBlock(editor),
  });

  const handleDownload = useFileDownloadHandler(download, block?.url, block?.name ?? "");

  if (!ui || !block || !block.url) return null;

  const label = ja.formatting_toolbar.file_download.tooltip[block.type];
  return (
    <ui.FormattingToolbar.Button
      className="bn-toolbar-button"
      mainTooltip={label}
      label={label}
      icon={<Icon name="download" size={16} />}
      onClick={handleDownload}
    />
  );
}

type PreviewTarget = {
  kind: "image" | "pdf";
  blockId: string;
  url: string;
  name: string;
  caption: string;
  alt?: string;
};

function useAttachmentPreviewHandler(editor: VeyloEditor, target: PreviewTarget | undefined) {
  return (event: MouseEvent) => {
    if (!target) return;
    openAttachmentPreview(editor, {
      ...target,
      returnFocusTo: event.currentTarget instanceof HTMLElement ? event.currentTarget : null,
    });
  };
}

/** Toolbar button launching fullscreen zoomable image preview or safe PDF preview. */
export function EditorAttachmentPreviewButton() {
  const ui = useComponentsContext();
  const editor: VeyloEditor = useBlockNoteEditor();

  const target = useEditorState({
    editor,
    selector: (): PreviewTarget | undefined => {
      const block = getSelectedAttachmentBlock(editor);
      if (!block || !isVeyloFileUrl(block.url)) return;
      if (block.type === "image") {
        return {
          kind: "image",
          blockId: block.id,
          url: block.url,
          name: block.name || "画像",
          caption: block.caption,
          alt: block.alt ?? "",
        };
      }
      if (block.type === "file" && isPdfFileName(block.name)) {
        return {
          kind: "pdf",
          blockId: block.id,
          url: block.url,
          name: block.name,
          caption: block.caption,
        };
      }
      return;
    },
  });

  const handlePreview = useAttachmentPreviewHandler(editor, target);
  if (!ui || !target) return null;

  const label = target.kind === "image" ? "拡大表示" : "PDFプレビュー";
  return (
    <ui.FormattingToolbar.Button
      className="bn-toolbar-button"
      mainTooltip={label}
      label={label}
      icon={<Icon name="eye" size={16} />}
      onClick={handlePreview}
    />
  );
}

function useMediaWidthHandler(editor: VeyloEditor, blockId: string, ratio: MediaWidthRatio) {
  return () => {
    setMediaPreviewWidth(editor, blockId, ratio);
  };
}

function MediaWidthOption({
  editor,
  blockId,
  ratio,
  label,
  selected,
}: {
  editor: VeyloEditor;
  blockId: string;
  ratio: MediaWidthRatio;
  label: string;
  selected: boolean;
}) {
  const handleClick = useMediaWidthHandler(editor, blockId, ratio);
  return (
    <MenuItem className="bn-ak-menu-item" onMouseDown={preventFocusOnTap} onClick={handleClick}>
      <span>{label}</span>
      {selected ? <Icon name="check" size={14} style={trailingCheckStyle} /> : null}
    </MenuItem>
  );
}

/** Direct tap-accessible width preset control for image and video blocks in the formatting toolbar. */
export function EditorMediaWidthButton() {
  const portalElement = usePortalElement();
  const editor: VeyloEditor = useBlockNoteEditor();

  const target = useEditorState({
    editor,
    selector: () => {
      if (!editor.isEditable) return;
      const block = getSelectedAttachmentBlock(editor);
      if (!block || (block.type !== "image" && block.type !== "video") || !block.url) return;
      return { id: block.id, previewWidth: block.previewWidth };
    },
  });

  if (!target) return null;

  const measuredWidth = editor.domElement?.firstElementChild?.clientWidth ?? 0;
  const containerWidth = measuredWidth > 0 ? measuredWidth : 640;
  const activeRatio = target.previewWidth ? target.previewWidth / containerWidth : 1;

  return (
    <MenuProvider placement="top">
      <MenuButton
        aria-label="表示幅を変更"
        className="bn-ak-button bn-ak-secondary"
        onMouseDown={preventFocusOnTap}
        render={<ToolbarItem />}
      >
        <Icon name="resize" size={16} />
      </MenuButton>
      <Menu
        unmountOnHide
        gutter={6}
        overflowPadding={8}
        className="bn-ak-menu"
        portal={portalElement !== null}
        portalElement={portalElement}
      >
        {WIDTH_PRESETS.map((preset) => (
          <MediaWidthOption
            key={preset.ratio}
            editor={editor}
            blockId={target.id}
            ratio={preset.ratio}
            label={preset.label}
            selected={Math.abs(activeRatio - preset.ratio) < 0.12}
          />
        ))}
      </Menu>
    </MenuProvider>
  );
}
