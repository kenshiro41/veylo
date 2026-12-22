import { preventFocusOnTap } from "@blocknote/react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
} from "react";
import type { ExpandedSection } from "@/ui/editor/mobile-block-menu-sections.client";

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
