import { FilePanelExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
  type FilePanelProps,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorState,
  usePortalElement,
} from "@blocknote/react";
import { type ChangeEvent, useState } from "react";
import { enqueueAttachmentFiles } from "@/ui/editor/editor-attachment-queue.client";
import { getSelectedAttachmentBlock } from "@/ui/editor/editor-attachment-toolbar.client";
import { type VeyloEditor } from "@/ui/editor/editor-commands.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-file-panel.module.css";

const FILE_BLOCK_TYPES = new Set(["image", "video", "audio", "file"]);

function getFileBlockPlaceholder(type: string): string {
  const placeholders = ja.file_panel.upload.file_placeholder;
  if (type === "image") return placeholders.image;
  if (type === "video") return placeholders.video;
  if (type === "audio") return placeholders.audio;
  return placeholders.file;
}

function getBlockAccept(editor: VeyloEditor, blockType: string): string {
  const specs: Record<string, { implementation?: { meta?: { fileBlockAccept?: string[] } } }> =
    editor.schema.blockSpecs;
  const accepted = specs[blockType]?.implementation?.meta?.fileBlockAccept;
  return accepted && accepted.length > 0 ? accepted.join(",") : "*/*";
}

function useFileSelectionHandler(
  editor: VeyloEditor,
  blockId: string,
  mode: "insert" | "replace",
  onComplete?: () => void,
) {
  return (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.currentTarget.files ? Array.from(event.currentTarget.files) : [];
    event.currentTarget.value = "";
    if (files.length === 0) return;
    if (onComplete) onComplete();
    else editor.getExtension(FilePanelExtension)?.closeMenu();
    enqueueAttachmentFiles(
      editor,
      files,
      mode === "replace"
        ? { mode: "replace", blockId }
        : { mode: "insert", anchorBlockId: blockId, placement: "after", replaceEmptyAnchor: true },
    );
  };
}

function UploadTabContent({
  blockId,
  mode,
  onComplete,
}: {
  blockId: string;
  mode: "insert" | "replace";
  onComplete?: () => void;
}) {
  const ui = useComponentsContext();
  const editor: VeyloEditor = useBlockNoteEditor();
  const handleSelected = useFileSelectionHandler(editor, blockId, mode, onComplete);
  const block = editor.getBlock(blockId);
  if (!ui || !block || !FILE_BLOCK_TYPES.has(block.type)) return null;

  const accept = getBlockAccept(editor, block.type);
  const placeholder = getFileBlockPlaceholder(block.type);
  const allowMultiple = mode !== "replace";

  return (
    <ui.FilePanel.TabPanel className="bn-tab-panel">
      <label className={styles.attachmentPicker}>
        <input
          className="bn-visually-hidden"
          type="file"
          accept={accept}
          multiple={allowMultiple}
          onChange={handleSelected}
        />
        <Icon name="upload" size={16} />
        {placeholder}
      </label>
      {block.type === "image" || block.type === "file" ? (
        <div className={styles.attachmentSecondaryActions}>
          {block.type === "file" ? (
            <label className={styles.attachmentSecondaryPicker}>
              <input
                className="bn-visually-hidden"
                type="file"
                accept="image/*"
                multiple={allowMultiple}
                onChange={handleSelected}
              />
              <Icon name="image" size={16} />
              写真を選択
            </label>
          ) : null}
          <label className={styles.attachmentSecondaryPicker}>
            <input
              className="bn-visually-hidden"
              type="file"
              accept="image/*"
              capture="environment"
              onChange={handleSelected}
            />
            <Icon name="camera" size={16} />
            カメラで撮影
          </label>
        </div>
      ) : null}
    </ui.FilePanel.TabPanel>
  );
}

/** Local-only encrypted attachment upload panel (no external URL embed tab). */
export function EditorFilePanel({
  blockId,
  mode = "insert",
  onComplete,
}: FilePanelProps & { mode?: "insert" | "replace"; onComplete?: () => void }) {
  const ui = useComponentsContext();
  const [openTab, setOpenTab] = useState(ja.file_panel.upload.title);
  if (!ui) return null;
  const tabs = [
    {
      name: ja.file_panel.upload.title,
      tabPanel: <UploadTabContent blockId={blockId} mode={mode} onComplete={onComplete} />,
    },
  ];
  return (
    <ui.FilePanel.Root
      className="bn-panel"
      defaultOpenTab={ja.file_panel.upload.title}
      openTab={openTab}
      setOpenTab={setOpenTab}
      tabs={tabs}
      loading={false}
    />
  );
}

function useReplacePopoverHandlers(editor: VeyloEditor, setOpen: (next: boolean) => void) {
  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) editor.focus();
  };
  const close = () => setOpen(false);
  return { handleOpenChange, close };
}

/** Toolbar replace button opening the local-only upload panel without external embed URLs. */
export function EditorFileReplaceButton() {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  const editor: VeyloEditor = useBlockNoteEditor();
  const [open, setOpen] = useState(false);
  const { handleOpenChange, close } = useReplacePopoverHandlers(editor, setOpen);

  const block = useEditorState({
    editor,
    selector: () => (editor.isEditable ? getSelectedAttachmentBlock(editor) : undefined),
  });

  if (!ui || !block) return null;

  const label = ja.formatting_toolbar.file_replace.tooltip[block.type];
  return (
    <ui.Generic.Popover.Root
      open={open}
      onOpenChange={handleOpenChange}
      portalElement={portalElement}
    >
      <ui.Generic.Popover.Trigger>
        <ui.FormattingToolbar.Button
          className="bn-toolbar-button"
          mainTooltip={label}
          label={label}
          icon={<Icon name="replace" size={16} />}
        />
      </ui.Generic.Popover.Trigger>
      <ui.Generic.Popover.Content
        className="bn-popover-content bn-panel-popover"
        variant="panel-popover"
      >
        <EditorFilePanel blockId={block.id} mode="replace" onComplete={close} />
      </ui.Generic.Popover.Content>
    </ui.Generic.Popover.Root>
  );
}
