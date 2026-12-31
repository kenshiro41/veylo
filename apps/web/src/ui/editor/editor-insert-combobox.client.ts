import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";
import { closeEditorInsertMenu, type VeyloEditor } from "@/ui/editor/editor-commands.client";

const IME_GUARDED_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Enter", "Escape"]);

function isImeComposing(event: ReactKeyboardEvent<HTMLElement>): boolean {
  return event.nativeEvent.isComposing || event.key === "Process";
}

/** Close the external insert/emoji menu and return focus to trigger origin when available. */
export function closeAndRestoreInsertFocus(
  editor: VeyloEditor,
  returnFocusTo: HTMLElement | null | undefined,
) {
  closeEditorInsertMenu(editor);
  if (returnFocusTo && returnFocusTo.isConnected && returnFocusTo.getClientRects().length > 0) {
    returnFocusTo.focus({ preventScroll: true });
    return;
  }
  editor.focus();
}

/** Shared auto-focus, IME composition guard, and Escape handling for insert combobox popovers. */
export function useInsertComboboxFocusAndKeys({
  editor,
  returnFocusTo,
}: {
  editor: VeyloEditor;
  returnFocusTo: HTMLElement | null | undefined;
}) {
  return useComboboxFocusAndKeys(() => closeAndRestoreInsertFocus(editor, returnFocusTo));
}

export function useComboboxFocusAndKeys(onEscape?: () => void) {
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const startComposition = () => setComposing(true);
  const endComposition = () => setComposing(false);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (composing || isImeComposing(event)) {
      if (IME_GUARDED_KEYS.has(event.key)) {
        event.stopPropagation();
      }
      return;
    }
    if (event.key === "Escape" && onEscape) {
      event.preventDefault();
      event.stopPropagation();
      onEscape();
    }
  };

  return { inputRef, composing, startComposition, endComposition, onKeyDown };
}

/** Stable click adapter wrapper hook for ComboboxItem options. */
export function useOptionClick<T>(value: T, onPick: (value: T) => void) {
  return () => onPick(value);
}
