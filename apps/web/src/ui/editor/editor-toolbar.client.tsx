import { FormattingToolbarExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
  BasicTextStyleButton,
  BlockTypeSelect,
  ColorStyleButton,
  CreateLinkButton,
  DesktopFormattingToolbarController,
  FileCaptionButton,
  FileDeleteButton,
  FileRenameButton,
  FormattingToolbar,
  MobileFormattingToolbarController,
  NestBlockButton,
  TableCellMergeButton,
  TextAlignButton,
  UnnestBlockButton,
  useBlockNoteEditor,
  useComponentsContext,
  useEditorFocus,
  useEditorState,
  useExtensionState,
  useVirtualKeyboard,
} from "@blocknote/react";
import { type MouseEvent, useEffect } from "react";
import {
  EditorAttachmentPreviewButton,
  EditorFileDownloadButton,
  EditorMediaWidthButton,
} from "@/ui/editor/editor-attachment-toolbar.client";
import {
  getEditorHistoryState,
  isChecklistBlockActive,
  runEditorRedo,
  runEditorUndo,
  toggleEditorChecklist,
} from "@/ui/editor/editor-block-actions.client";
import {
  getEditorBlockTypeSelectItems,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { formattingToolbarFloatingOptions } from "@/ui/editor/editor-controllers.client";
import { EditorFileReplaceButton } from "@/ui/editor/editor-file-panel.client";
import { getTableCursorContext } from "@/ui/editor/editor-table-actions.client";
import { TableEditingToolbarItems } from "@/ui/editor/editor-toolbar-table.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-mobile.module.css";

const FILE_BLOCK_TYPES = new Set(["image", "video", "audio", "file"]);
const ACTIVE_MOBILE_TOOLBAR_SELECTOR =
  '.bn-mobile-formatting-toolbar, [data-testid="compact-editor-dock"]';

function useKeepMobileCaretVisible() {
  const editor = useBlockNoteEditor();
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    let frame = 0;
    const revealCaret = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!editor.domElement || !editor.isFocused()) return;
        const view = editor.prosemirrorView;
        const { selection } = view.state;
        if (!selection.empty || !selection.$from.parent.isTextblock) return;
        const toolbar = document.querySelector<HTMLElement>(ACTIVE_MOBILE_TOOLBAR_SELECTOR);
        if (!toolbar) return;
        const caret = view.coordsAtPos(selection.head);
        const toolbarTop =
          viewport.offsetTop + viewport.height - toolbar.offsetHeight / viewport.scale;
        const overlap = caret.bottom - toolbarTop + 8;
        if (overlap > 0) window.scrollBy({ top: overlap, behavior: "instant" });
      });
    };
    viewport.addEventListener("resize", revealCaret);
    document.addEventListener("selectionchange", revealCaret);
    revealCaret();
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("resize", revealCaret);
      document.removeEventListener("selectionchange", revealCaret);
    };
  }, [editor]);
}

function useCompactToolbarMode(editor: VeyloEditor) {
  return useEditorState({
    editor,
    selector: () => {
      const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
      const history = getEditorHistoryState(editor);
      const tableCtx = getTableCursorContext(editor);
      return {
        isFileBlock: blocks.length === 1 && FILE_BLOCK_TYPES.has(blocks[0].type),
        hasSelection: !editor.prosemirrorState.selection.empty,
        canUndo: history.canUndo,
        canRedo: history.canRedo,
        isChecklist: isChecklistBlockActive(editor),
        isInTable: tableCtx !== null,
        canMergeSelection: tableCtx?.canMergeSelection ?? false,
      };
    },
  });
}

function useToolbarCoreActions(editor: VeyloEditor) {
  const handleAddBlock = (event: MouseEvent) => {
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    openEditorInsertMenu(editor, undefined, origin);
  };
  const handleUndo = () => {
    runEditorUndo(editor);
  };
  const handleRedo = () => {
    runEditorRedo(editor);
  };
  const handleToggleChecklist = () => {
    toggleEditorChecklist(editor);
  };
  return { handleAddBlock, handleUndo, handleRedo, handleToggleChecklist };
}

function AddBlockToolbarButton({ editor }: { editor: VeyloEditor }) {
  const ui = useComponentsContext();
  const { handleAddBlock } = useToolbarCoreActions(editor);
  if (!ui) return null;
  return (
    <ui.FormattingToolbar.Button
      label={ja.side_menu.add_block_label}
      mainTooltip={ja.side_menu.add_block_label}
      icon={<Icon name="plus" size={16} />}
      onClick={handleAddBlock}
    />
  );
}

function HistoryToolbarButtons({
  editor,
  canUndo,
  canRedo,
}: {
  editor: VeyloEditor;
  canUndo: boolean;
  canRedo: boolean;
}) {
  const ui = useComponentsContext();
  const { handleUndo, handleRedo } = useToolbarCoreActions(editor);
  if (!ui) return null;
  return (
    <>
      <ui.FormattingToolbar.Button
        label="元に戻す"
        mainTooltip="元に戻す"
        isDisabled={!canUndo}
        icon={<Icon name="undo" size={16} />}
        onClick={handleUndo}
      />
      <ui.FormattingToolbar.Button
        label="やり直す"
        mainTooltip="やり直す"
        isDisabled={!canRedo}
        icon={<Icon name="redo" size={16} />}
        onClick={handleRedo}
      />
    </>
  );
}

function ChecklistToggleToolbarButton({
  editor,
  active,
}: {
  editor: VeyloEditor;
  active: boolean;
}) {
  const ui = useComponentsContext();
  const { handleToggleChecklist } = useToolbarCoreActions(editor);
  if (!ui) return null;
  return (
    <ui.FormattingToolbar.Button
      label="チェックリスト"
      mainTooltip="チェックリスト"
      isSelected={active}
      icon={<Icon name="checkList" size={16} />}
      onClick={handleToggleChecklist}
    />
  );
}

function FileActionToolbarItems() {
  return (
    <>
      <EditorAttachmentPreviewButton />
      <EditorMediaWidthButton />
      <FileCaptionButton />
      <EditorFileReplaceButton />
      <FileRenameButton />
      <EditorFileDownloadButton />
      <FileDeleteButton />
    </>
  );
}

function FileSelectionItems({ editor }: { editor: VeyloEditor }) {
  return (
    <>
      <AddBlockToolbarButton editor={editor} />
      <FileActionToolbarItems />
      <MobileBlockActionsMenu showFormatting={false} />
    </>
  );
}

const WIDE_SELECTION_STYLES = ["bold", "italic", "underline", "strike"] as const;
const COMPACT_SELECTION_STYLES = ["bold", "italic", "underline"] as const;

function SelectionToolbarItems({
  editor,
  wide,
  canUndo,
  canRedo,
  canMergeSelection,
}: {
  editor: VeyloEditor;
  wide: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canMergeSelection: boolean;
}) {
  const blockTypeItems = wide ? getEditorBlockTypeSelectItems(editor) : undefined;
  const stylesList = wide ? WIDE_SELECTION_STYLES : COMPACT_SELECTION_STYLES;
  return (
    <>
      {wide ? (
        <>
          <AddBlockToolbarButton editor={editor} />
          <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
          <BlockTypeSelect items={blockTypeItems} />
        </>
      ) : null}
      {stylesList.map((style) => (
        <BasicTextStyleButton key={style} basicTextStyle={style} />
      ))}
      <ColorStyleButton />
      <CreateLinkButton />
      {canMergeSelection ? <TableCellMergeButton /> : null}
      {wide ? (
        <>
          <NestBlockButton />
          <UnnestBlockButton />
        </>
      ) : null}
      <MobileBlockActionsMenu showFormatting />
    </>
  );
}

function EditingToolbarItems({
  editor,
  wide,
  canUndo,
  canRedo,
  isChecklist,
}: {
  editor: VeyloEditor;
  wide: boolean;
  canUndo: boolean;
  canRedo: boolean;
  isChecklist: boolean;
}) {
  return (
    <>
      <AddBlockToolbarButton editor={editor} />
      <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
      <ChecklistToggleToolbarButton editor={editor} active={isChecklist} />
      <BasicTextStyleButton basicTextStyle="bold" />
      {wide ? (
        <>
          <BasicTextStyleButton basicTextStyle="italic" />
          <BasicTextStyleButton basicTextStyle="underline" />
          <ColorStyleButton />
          <CreateLinkButton />
          <NestBlockButton />
          <UnnestBlockButton />
        </>
      ) : null}
      <MobileBlockActionsMenu showFormatting />
    </>
  );
}

function CompactToolbarContent({ forceSelectionMode }: { forceSelectionMode?: boolean }) {
  const editor: VeyloEditor = useBlockNoteEditor();
  const wide = useMediaQuery("(min-width: 520px)");
  const { isFileBlock, hasSelection, canUndo, canRedo, isChecklist, isInTable, canMergeSelection } =
    useCompactToolbarMode(editor);

  if (isFileBlock) {
    return (
      <FormattingToolbar>
        <FileSelectionItems editor={editor} />
      </FormattingToolbar>
    );
  }
  if (forceSelectionMode || hasSelection) {
    return (
      <FormattingToolbar>
        <SelectionToolbarItems
          editor={editor}
          wide={wide}
          canUndo={canUndo}
          canRedo={canRedo}
          canMergeSelection={canMergeSelection}
        />
      </FormattingToolbar>
    );
  }
  if (isInTable) {
    return (
      <FormattingToolbar>
        <TableEditingToolbarItems
          editor={editor}
          wide={wide}
          addBlockButton={<AddBlockToolbarButton editor={editor} />}
          historyButtons={
            <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
          }
        />
      </FormattingToolbar>
    );
  }
  return (
    <FormattingToolbar>
      <EditingToolbarItems
        editor={editor}
        wide={wide}
        canUndo={canUndo}
        canRedo={canRedo}
        isChecklist={isChecklist}
      />
    </FormattingToolbar>
  );
}

function MobileCompactFormattingToolbar() {
  useKeepMobileCaretVisible();
  return <CompactToolbarContent />;
}

function CompactSelectionFormattingToolbar() {
  return <CompactToolbarContent forceSelectionMode />;
}

function CompactBottomDock() {
  useKeepMobileCaretVisible();
  return (
    <section
      className={styles.compactDock}
      data-testid="compact-editor-dock"
      aria-label="モバイル編集ツールバー"
    >
      <CompactToolbarContent />
    </section>
  );
}

/** Stateful toolbar controller for compact viewports across keyboard, selection, and hardware-keyboard editing. */
export function CompactFormattingToolbarController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const touch = useMediaQuery("(any-pointer: coarse)");
  const keyboardOpen = useVirtualKeyboard();
  const focused = useEditorFocus({ includeEditorUI: true });
  const toolbarShown = useExtensionState(FormattingToolbarExtension, { editor });

  if (!editor.isEditable) return null;
  if (touch && keyboardOpen) {
    return <MobileFormattingToolbarController formattingToolbar={MobileCompactFormattingToolbar} />;
  }
  return (
    <>
      <DesktopFormattingToolbarController
        formattingToolbar={CompactSelectionFormattingToolbar}
        floatingUIOptions={formattingToolbarFloatingOptions}
      />
      {!keyboardOpen && focused && !toolbarShown ? <CompactBottomDock /> : null}
    </>
  );
}

const DESKTOP_BASIC_STYLES = ["bold", "italic", "underline", "strike", "code"] as const;
const DESKTOP_ALIGNMENTS = ["left", "center", "right"] as const;

/** Shared formatting toolbar with unified Veylo block type labels, safe attachment actions, and icons. */
export function EditorFormattingToolbar() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const blockTypeItems = getEditorBlockTypeSelectItems(editor);
  return (
    <FormattingToolbar>
      <BlockTypeSelect items={blockTypeItems} />
      <TableCellMergeButton />
      <FileActionToolbarItems />
      {DESKTOP_BASIC_STYLES.map((style) => (
        <BasicTextStyleButton key={style} basicTextStyle={style} />
      ))}
      {DESKTOP_ALIGNMENTS.map((alignment) => (
        <TextAlignButton key={alignment} textAlignment={alignment} />
      ))}
      <ColorStyleButton />
      <NestBlockButton />
      <UnnestBlockButton />
      <CreateLinkButton />
    </FormattingToolbar>
  );
}
