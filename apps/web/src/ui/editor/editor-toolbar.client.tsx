import { components } from "@blocknote/ariakit";
import { SuggestionMenu } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
  DesktopFormattingToolbarController,
  FormattingToolbar,
  getFormattingToolbarItems,
  MobileFormattingToolbarController,
  useBlockNoteEditor,
  useExtension,
  useVirtualKeyboard,
} from "@blocknote/react";
import { useEffect } from "react";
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
    <DesktopFormattingToolbarController formattingToolbar={CompactFormattingToolbar} />
  );
}

function MobileCompactFormattingToolbar() {
  useKeepMobileCaretVisible();
  return <CompactFormattingToolbar />;
}

function useOpenBlockMenu() {
  const editor = useBlockNoteEditor();
  const suggestionMenu = useExtension(SuggestionMenu);

  return () => {
    const { block } = editor.getTextCursorPosition();
    const target =
      Array.isArray(block.content) && block.content.length === 0
        ? block
        : editor.insertBlocks([{ type: "paragraph" }], block, "after")[0];
    editor.setTextCursorPosition(target);
    suggestionMenu.openSuggestionMenu("/");
  };
}

function CompactFormattingToolbar() {
  const openBlockMenu = useOpenBlockMenu();
  return (
    <FormattingToolbar>
      <components.FormattingToolbar.Button
        label={ja.side_menu.add_block_label}
        mainTooltip={ja.side_menu.add_block_label}
        icon={<Icon name="plus" size={16} />}
        onClick={openBlockMenu}
      />
      {getFormattingToolbarItems()}
    </FormattingToolbar>
  );
}
