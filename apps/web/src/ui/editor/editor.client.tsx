import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  BlockNoteViewRaw,
  ComponentsContext,
  DesktopFormattingToolbarController,
  EmojiPickerController,
  FilePanelController,
  LinkToolbarController,
  SideMenuController,
  TableHandlesController,
  useCreateBlockNote,
} from "@blocknote/react";
import { useEffect, useState } from "react";
import * as Y from "yjs";
import {
  createAttachmentUrlPool,
  registerEditorUrlPool,
} from "@/application/attachments/attachment-url-pool.client";
import { prepareBody } from "@/application/pages/page-crdt.client";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import {
  attachmentUrl,
  markPageDirty,
  pageDocument,
  releaseAttachmentUrl,
  report,
  saveEditorBody,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { codeHighlightExtension } from "@/ui/editor/code-highlight-plugin.client";
import { type EditorOutlineTarget } from "@/ui/editor/document-outline-dom.client";
import { attachmentDropExtension } from "@/ui/editor/editor-attachment-drop.client";
import { EditorAttachmentPreviewController } from "@/ui/editor/editor-attachment-preview.client";
import { bindEditorAttachmentUploader } from "@/ui/editor/editor-attachment-queue.client";
import { EditorAttachmentStatusBar } from "@/ui/editor/editor-attachment-status.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import {
  EditorSideMenu,
  EditorTableCellHandle,
  EditorTableExtendButton,
  EditorTableHandle,
  emojiPickerFloatingOptions,
  filePanelFloatingOptions,
  formattingToolbarFloatingOptions,
  linkToolbarFloatingOptions,
  sideMenuFloatingOptions,
} from "@/ui/editor/editor-controllers.client";
import {
  type EditorBodyHandle,
  useEditorBodyHandle,
  useEditorOutlineTarget,
  useEditorReplaceTarget,
} from "@/ui/editor/editor-desktop-hooks.client";
import {
  desktopEditingExtension,
  keepColorsOnEnter,
  restoreYUndoOnRemount,
} from "@/ui/editor/editor-extensions.client";
import { EditorFilePanel } from "@/ui/editor/editor-file-panel.client";
import { EditorInsertMenuController } from "@/ui/editor/editor-insert-menu.client";
import {
  EditorLinkToolbar,
  handleEditorLinkClick,
  ReadOnlyLinkToolbarController,
} from "@/ui/editor/editor-link-toolbar.client";
import { EditorInlineMathController } from "@/ui/editor/editor-math-popover.client";
import { EditorPageMentionController } from "@/ui/editor/editor-mention-menu.client";
import { EditorSlashMenuController } from "@/ui/editor/editor-slash-menu.client";
import {
  handleEditorPaste,
  tableEnhancementsExtension,
} from "@/ui/editor/editor-table-extension.client";
import {
  CompactFormattingToolbarController,
  EditorFormattingToolbar,
} from "@/ui/editor/editor-toolbar.client";
import {
  type EditorReplaceTarget,
  type EditorSearchTarget,
} from "@/ui/editor/page-find-dom.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { type Item } from "@veylo/core";
import blockStyles from "@/ui/editor/editor-blocks.module.css";
import calloutTocStyles from "@/ui/editor/editor-callout-toc.module.css";
import codeBlockStyles from "@/ui/editor/editor-code-block.module.css";
import mathStyles from "@/ui/editor/editor-math.module.css";
import mediaStyles from "@/ui/editor/editor-media.module.css";
import tableStyles from "@/ui/editor/editor-table.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";
import styles from "@/ui/editor/editor.module.css";

const EDITOR_SURFACE_CLASS = [
  "veylo-editor",
  themeStyles.theme,
  styles.root,
  blockStyles.blocks,
  calloutTocStyles.calloutToc,
  mathStyles.math,
  codeBlockStyles.codeBlock,
  tableStyles.table,
  mediaStyles.media,
].join(" ");

export type { EditorBodyHandle };

function createEditorAttachments() {
  return createAttachmentUrlPool({
    resolveUrl: attachmentUrl,
    releaseUrl: releaseAttachmentUrl,
  });
}

function usePageEditor(item: Pick<Item, "id">) {
  const [attachments] = useState(createEditorAttachments);
  const page = pageDocument(item.id);
  useEffect(() => prepareBody(page), [page]);
  const editor = useCreateBlockNote(
    withCollaboration({
      collaboration: {
        fragment: page.doc.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
      domAttributes: { editor: { "aria-label": "ページ本文" } },
      extensions: [
        keepColorsOnEnter,
        restoreYUndoOnRemount,
        desktopEditingExtension,
        codeHighlightExtension,
        tableEnhancementsExtension,
        attachmentDropExtension,
      ],
      links: { onClick: handleEditorLinkClick },
      pasteHandler: handleEditorPaste,
      uploadFile: (file) =>
        uploadAttachment(file, page).catch((error: unknown) => {
          report(error);
          throw error;
        }),
      resolveFileUrl: attachments.resolve,
    }),
    [page.doc],
  );
  useEffect(() => registerEditorUrlPool(editor, attachments), [attachments, editor]);
  useEffect(
    () =>
      bindEditorAttachmentUploader(editor, (file, options) =>
        uploadAttachment(file, page, options),
      ),
    [editor, page],
  );
  useEffect(() => attachments.release, [attachments]);
  return { editor, doc: page.doc };
}

type SaveableEditor = Pick<ReturnType<typeof usePageEditor>["editor"], "onChange"> & {
  prosemirrorView?: { readonly composing: boolean; readonly dom?: HTMLElement };
};

function createEditorSaveScheduler(editor: SaveableEditor, doc: Y.Doc, itemId: string) {
  let pendingEdit = false;
  let composing = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const isEditorTarget = (target: EventTarget | null) => {
    const dom = editor.prosemirrorView?.dom;
    return !dom || (target instanceof Node && dom.contains(target));
  };
  const isComposing = () => {
    if (!composing) return false;
    if (editor.prosemirrorView?.composing === false) composing = false;
    return composing;
  };
  const submit = () => {
    if (!pendingEdit || doc.isDestroyed || useVault.getState().phase !== "open") return false;
    pendingEdit = false;
    try {
      // VaultPages owns submitted writes, failure reporting and retries.
      saveEditorBody(itemId, doc).catch(() => {});
      return true;
    } catch (error) {
      pendingEdit = true;
      report(error);
      return false;
    }
  };
  const flush = () => {
    composing = false;
    clearTimeout(timer);
    timer = undefined;
    submit();
  };
  const saveBatch = () => {
    if (isComposing()) {
      timer = setTimeout(saveBatch, 450);
      return;
    }
    timer = submit() ? setTimeout(saveBatch, 450) : undefined;
  };
  const markDirty = () => {
    if (doc.isDestroyed || useVault.getState().phase !== "open") return;
    pendingEdit = true;
    markPageDirty(itemId);
    if (timer !== undefined) return;
    // Hold pre-edit IME text until commit or teardown, while saving non-IME edits immediately.
    if (!isComposing()) queueMicrotask(submit);
    timer = setTimeout(saveBatch, 450);
  };
  const startComposition = (event: CompositionEvent) => {
    if (isEditorTarget(event.target)) composing = true;
  };
  const endComposition = (event: CompositionEvent) => {
    if (!composing && !isEditorTarget(event.target)) return;
    composing = false;
    // ProseMirror flushes pending composition DOM mutations in a microtask on compositionend.
    queueMicrotask(flush);
  };
  return { flush, markDirty, startComposition, endComposition };
}

function useEditorSave(editor: SaveableEditor, doc: Y.Doc, itemId: string, readOnly: boolean) {
  useEffect(() => {
    const { flush, markDirty, startComposition, endComposition } = createEditorSaveScheduler(
      editor,
      doc,
      itemId,
    );
    const unsubscribe = readOnly ? undefined : editor.onChange(markDirty, false);
    const onUndoRedo = (transaction: Y.Transaction) => {
      // BlockNote's onChange(..., false) filters y-sync$ transactions including local Undo/Redo.
      if (transaction.origin instanceof Y.UndoManager && transaction.changedParentTypes.size > 0) {
        markDirty();
      }
    };
    if (!readOnly) {
      doc.on("afterTransaction", onUndoRedo);
      document.addEventListener("compositionstart", startComposition);
      document.addEventListener("compositionend", endComposition);
    }
    const visibility = () => {
      if (document.hidden) flush();
    };
    window.addEventListener("veylo:flush", flush);
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      flush();
      unsubscribe?.();
      if (!readOnly) {
        doc.off("afterTransaction", onUndoRedo);
        document.removeEventListener("compositionstart", startComposition);
        document.removeEventListener("compositionend", endComposition);
      }
      window.removeEventListener("veylo:flush", flush);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [doc, editor, itemId, readOnly]);
}

function useEditorSearchTarget(
  editor: ReturnType<typeof usePageEditor>["editor"],
  doc: Y.Doc,
  onSearchTargetChange?: (target: EditorSearchTarget | null) => void,
) {
  useEffect(() => {
    if (!onSearchTargetChange) return;
    const target: EditorSearchTarget = {
      getDoc: () => editor.prosemirrorState.doc,
      domAtPos: (pos) => editor.prosemirrorView.domAtPos(pos),
      subscribe: (listener) => {
        let scheduled = false;
        let active = true;
        const notify = () => {
          if (scheduled || !active) return;
          scheduled = true;
          queueMicrotask(() => {
            scheduled = false;
            if (active) listener();
          });
        };
        const unsubscribeEditor = editor.onChange(notify, true);
        doc.on("afterTransaction", notify);
        return () => {
          active = false;
          unsubscribeEditor();
          doc.off("afterTransaction", notify);
        };
      },
    };
    onSearchTargetChange(target);
    return () => onSearchTargetChange(null);
  }, [doc, editor, onSearchTargetChange]);
}

export default function Editor({
  item,
  dark,
  readOnly,
  onSearchTargetChange,
  onReplaceTargetChange,
  onOutlineTargetChange,
  onBodyHandleChange,
  onBodySelectionChange,
}: {
  item: Pick<Item, "id">;
  dark: boolean;
  readOnly: boolean;
  onSearchTargetChange?: (target: EditorSearchTarget | null) => void;
  onReplaceTargetChange?: (target: EditorReplaceTarget | null) => void;
  onOutlineTargetChange?: (target: EditorOutlineTarget | null) => void;
  onBodyHandleChange?: (handle: EditorBodyHandle | null) => void;
  onBodySelectionChange?: (range: { anchor: number; head: number }) => void;
}) {
  const { editor, doc } = usePageEditor(item);
  useEditorSave(editor, doc, item.id, readOnly);
  useEditorSearchTarget(editor, doc, onSearchTargetChange);
  useEditorReplaceTarget(editor, readOnly, onReplaceTargetChange);
  useEditorOutlineTarget(editor, doc, onOutlineTargetChange);
  useEditorBodyHandle(editor, onBodyHandleChange, onBodySelectionChange);
  return <EditorView editor={editor} dark={dark} readOnly={readOnly} />;
}

export function EditorView({
  editor,
  dark,
  readOnly,
}: {
  editor: typeof editorSchema.BlockNoteEditor;
  dark: boolean;
  readOnly: boolean;
}) {
  const compact = useMediaQuery("(max-width: 960px)");
  return (
    <ComponentsContext.Provider value={editorComponents}>
      <BlockNoteViewRaw
        className={EDITOR_SURFACE_CLASS}
        editor={editor}
        editable={!readOnly}
        theme={dark ? "dark" : "light"}
        sideMenu={false}
        formattingToolbar={false}
        slashMenu={false}
        linkToolbar={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
      >
        {!readOnly ? (
          <>
            <EditorSlashMenuController />
            <EditorPageMentionController />
            <EditorInsertMenuController />
            <EditorInlineMathController />
            <EmojiPickerController
              triggerCharacter=":"
              floatingUIOptions={emojiPickerFloatingOptions}
            />
            <FilePanelController
              filePanel={EditorFilePanel}
              floatingUIOptions={filePanelFloatingOptions}
            />
            <EditorAttachmentStatusBar />
            <LinkToolbarController
              linkToolbar={EditorLinkToolbar}
              floatingUIOptions={linkToolbarFloatingOptions}
            />
            {compact ? (
              <CompactFormattingToolbarController />
            ) : (
              <>
                <TableHandlesController
                  tableHandle={EditorTableHandle}
                  tableCellHandle={EditorTableCellHandle}
                  extendButton={EditorTableExtendButton}
                />
                <DesktopFormattingToolbarController
                  formattingToolbar={EditorFormattingToolbar}
                  floatingUIOptions={formattingToolbarFloatingOptions}
                />
                <SideMenuController
                  sideMenu={EditorSideMenu}
                  floatingUIOptions={sideMenuFloatingOptions}
                />
              </>
            )}
          </>
        ) : (
          <ReadOnlyLinkToolbarController />
        )}
        <EditorAttachmentPreviewController />
      </BlockNoteViewRaw>
    </ComponentsContext.Provider>
  );
}
