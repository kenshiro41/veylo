import { preventFocusOnTap } from "@blocknote/react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
} from "react";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  moveEditorBlock,
  nestEditorBlock,
  unnestEditorBlock,
} from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import type { ExpandedSection } from "@/ui/editor/mobile-block-menu-sections.client";

export function useBlockActions(editor: VeyloEditor, blockId: string) {
  return {
    moveUp: () => moveEditorBlock(editor, "up", blockId),
    moveDown: () => moveEditorBlock(editor, "down", blockId),
    nest: () => nestEditorBlock(editor, blockId),
    unnest: () => unnestEditorBlock(editor, blockId),
    duplicate: () => duplicateEditorBlock(editor, blockId),
    remove: () => deleteEditorBlock(editor, blockId),
  };
}

const MENU_TRIGGER_KEYS = new Set(["Enter", " ", "ArrowDown", "ArrowUp"]);

export function useMenuTriggerHandlers(
  setOpenedByKeyboard: (next: boolean) => void,
  openedByKeyboardRef: RefObject<boolean>,
) {
  return {
    handleTriggerPointerDown: () => {
      openedByKeyboardRef.current = false;
      setOpenedByKeyboard(false);
    },
    handleTriggerMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
      openedByKeyboardRef.current = false;
      setOpenedByKeyboard(false);
      preventFocusOnTap(event);
    },
    handleTriggerKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (MENU_TRIGGER_KEYS.has(event.key)) {
        openedByKeyboardRef.current = true;
        setOpenedByKeyboard(true);
      }
    },
    handleTriggerClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (event.detail === 0) {
        openedByKeyboardRef.current = true;
        setOpenedByKeyboard(true);
      }
    },
  };
}

export function useMenuAutoFocus(uiMode: string, openedByKeyboardRef: RefObject<boolean>) {
  return (element: HTMLElement | null) =>
    uiMode !== "mobile" ||
    openedByKeyboardRef.current ||
    element?.getAttribute("role") === "menuitem";
}

export function useMenuOpenChange(
  setExpanded: (next: ExpandedSection) => void,
  setOpenedByKeyboard: (next: boolean) => void,
  openedByKeyboardRef: RefObject<boolean>,
) {
  return (open: boolean) => {
    if (!open) {
      openedByKeyboardRef.current = false;
      setExpanded("none");
      setOpenedByKeyboard(false);
    }
  };
}
