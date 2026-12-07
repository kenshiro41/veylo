import { ja } from "@blocknote/core/locales";
import {
  DesktopFormattingToolbarController,
  FormattingToolbar,
  getFormattingToolbarItems,
  MobileFormattingToolbarController,
  useBlockNoteEditor,
  useComponentsContext,
  useVirtualKeyboard,
} from "@blocknote/react";
import { type MouseEvent, useEffect } from "react";
import {
  getEditorBlockTypeSelectItems,
  openEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { formattingToolbarFloatingOptions } from "@/ui/editor/editor-controllers.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { Icon } from "@/ui/primitives/icon";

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
        const toolbar = document.querySelector<HTMLElement>(".bn-mobile-formatting-toolbar");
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

export function CompactFormattingToolbarController() {
  const touch = useMediaQuery("(any-pointer: coarse)");
  const keyboardOpen = useVirtualKeyboard();
  return touch && keyboardOpen ? (
    <MobileFormattingToolbarController formattingToolbar={MobileCompactFormattingToolbar} />
  ) : (
    <DesktopFormattingToolbarController
      formattingToolbar={CompactFormattingToolbar}
      floatingUIOptions={formattingToolbarFloatingOptions}
    />
  );
}

function MobileCompactFormattingToolbar() {
  useKeepMobileCaretVisible();
  return <CompactFormattingToolbar />;
}

/** Shared formatting toolbar with unified Veylo block type labels and icons. */
export function EditorFormattingToolbar() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const blockTypeItems = getEditorBlockTypeSelectItems(editor);
  return <FormattingToolbar blockTypeSelectItems={blockTypeItems} />;
}

function useCompactAddBlock(editor: VeyloEditor) {
  return (event: MouseEvent) => {
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    openEditorInsertMenu(editor, undefined, origin);
  };
}

function CompactFormattingToolbar() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const ui = useComponentsContext();
  const blockTypeItems = getEditorBlockTypeSelectItems(editor);
  const handleAddBlock = useCompactAddBlock(editor);

  return (
    <FormattingToolbar>
      {ui ? (
        <ui.FormattingToolbar.Button
          label={ja.side_menu.add_block_label}
          mainTooltip={ja.side_menu.add_block_label}
          icon={<Icon name="plus" size={16} />}
          onClick={handleAddBlock}
        />
      ) : null}
      {getFormattingToolbarItems(blockTypeItems)}
    </FormattingToolbar>
  );
}
