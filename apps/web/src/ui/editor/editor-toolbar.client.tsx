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
  FileDownloadButton,
  FilePreviewButton,
  FileRenameButton,
  FileReplaceButton,
  FormattingToolbar,
  MobileFormattingToolbarController,
  NestBlockButton,
  TableCellMergeButton,
  UIModeContext,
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
import { getTableCursorContext } from "@/ui/editor/editor-table-actions.client";
import { TableEditingToolbarItems } from "@/ui/editor/editor-toolbar-table.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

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
  const isFileBlock = useEditorState({
    editor,
    selector: () => {
      const blocks = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
      return blocks.length === 1 && FILE_BLOCK_TYPES.has(blocks[0].type);
    },
  });
  const hasSelection = useEditorState({
    editor,
    selector: () => !editor.prosemirrorState.selection.empty,
  });
  const canUndo = useEditorState({
    editor,
    selector: () => getEditorHistoryState(editor).canUndo,
  });
  const canRedo = useEditorState({
    editor,
    selector: () => getEditorHistoryState(editor).canRedo,
  });
  const isChecklist = useEditorState({
    editor,
    selector: () => isChecklistBlockActive(editor),
  });
  const isInTable = useEditorState({
    editor,
    selector: () => getTableCursorContext(editor) !== null,
  });
  const canMergeSelection = useEditorState({
    editor,
    selector: () => getTableCursorContext(editor)?.canMergeSelection ?? false,
  });
  return { isFileBlock, hasSelection, canUndo, canRedo, isChecklist, isInTable, canMergeSelection };
}

function useAddBlockAction(editor: VeyloEditor) {
  return (event: MouseEvent) => {
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    openEditorInsertMenu(editor, undefined, origin);
  };
}

function useUndoAction(editor: VeyloEditor) {
  return () => {
    runEditorUndo(editor);
  };
}

function useRedoAction(editor: VeyloEditor) {
  return () => {
    runEditorRedo(editor);
  };
}

function useChecklistAction(editor: VeyloEditor) {
  return () => {
    toggleEditorChecklist(editor);
  };
}

function AddBlockToolbarButton({ editor }: { editor: VeyloEditor }) {
  const ui = useComponentsContext();
  const handleAddBlock = useAddBlockAction(editor);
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
  const handleUndo = useUndoAction(editor);
  const handleRedo = useRedoAction(editor);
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
  const handleToggle = useChecklistAction(editor);
  if (!ui) return null;
  return (
    <ui.FormattingToolbar.Button
      label="チェックリスト"
      mainTooltip="チェックリスト"
      isSelected={active}
      icon={<Icon name="checkList" size={16} />}
      onClick={handleToggle}
    />
  );
}

function FileSelectionItems({ editor }: { editor: VeyloEditor }) {
  return (
    <>
      <AddBlockToolbarButton editor={editor} />
      <FileCaptionButton />
      <FileReplaceButton />
      <FileRenameButton />
      <FileDownloadButton />
      <FilePreviewButton />
      <FileDeleteButton />
      <MobileBlockActionsMenu showFormatting={false} />
    </>
  );
}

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
  if (wide) {
    return (
      <>
        <AddBlockToolbarButton editor={editor} />
        <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
        <BlockTypeSelect items={blockTypeItems} />
        <BasicTextStyleButton basicTextStyle="bold" />
        <BasicTextStyleButton basicTextStyle="italic" />
        <BasicTextStyleButton basicTextStyle="underline" />
        <BasicTextStyleButton basicTextStyle="strike" />
        <ColorStyleButton />
        <CreateLinkButton />
        {canMergeSelection ? <TableCellMergeButton /> : null}
        <NestBlockButton />
        <UnnestBlockButton />
        <MobileBlockActionsMenu showFormatting />
      </>
    );
  }
  return (
    <>
      <BasicTextStyleButton basicTextStyle="bold" />
      <BasicTextStyleButton basicTextStyle="italic" />
      <BasicTextStyleButton basicTextStyle="underline" />
      <ColorStyleButton />
      <CreateLinkButton />
      {canMergeSelection ? <TableCellMergeButton /> : null}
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
  if (wide) {
    return (
      <>
        <AddBlockToolbarButton editor={editor} />
        <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
        <ChecklistToggleToolbarButton editor={editor} active={isChecklist} />
        <BasicTextStyleButton basicTextStyle="bold" />
        <BasicTextStyleButton basicTextStyle="italic" />
        <BasicTextStyleButton basicTextStyle="underline" />
        <ColorStyleButton />
        <CreateLinkButton />
        <NestBlockButton />
        <UnnestBlockButton />
        <MobileBlockActionsMenu showFormatting />
      </>
    );
  }
  return (
    <>
      <AddBlockToolbarButton editor={editor} />
      <HistoryToolbarButtons editor={editor} canUndo={canUndo} canRedo={canRedo} />
      <ChecklistToggleToolbarButton editor={editor} active={isChecklist} />
      <BasicTextStyleButton basicTextStyle="bold" />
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
    <UIModeContext.Provider value="mobile">
      <section
        className={styles.compactDock}
        data-testid="compact-editor-dock"
        aria-label="モバイル編集ツールバー"
      >
        <CompactToolbarContent />
      </section>
    </UIModeContext.Provider>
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

/** Shared formatting toolbar with unified Veylo block type labels and icons. */
export function EditorFormattingToolbar() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const blockTypeItems = getEditorBlockTypeSelectItems(editor);
  return <FormattingToolbar blockTypeSelectItems={blockTypeItems} />;
}
