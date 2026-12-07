import { ComboboxItem, ComboboxList, ComboboxProvider } from "@ariakit/react";
import type { FrimousseEmoji } from "@blocknote/core/emoji-data";
import { BlockPopover, useBlockNoteEditor } from "@blocknote/react";
import {
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { normalizeCommandQuery } from "@/ui/editor/editor-command-catalog";
import {
  closeEditorInsertMenu,
  commitEditorEmojiInsert,
  type EditorInsertMenuState,
  getEditorBlockCommands,
  getEditorInsertMenuState,
  subscribeEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { EditorSlashMenuView, type SlashMenuItemView } from "@/ui/editor/editor-slash-menu.client";

type PopoverFloatingOptions = NonNullable<
  ComponentProps<typeof BlockPopover>["useFloatingOptions"]
>;
type FloatingMiddleware = NonNullable<PopoverFloatingOptions["middleware"]>[number];
type EmojiMenuState = Extract<EditorInsertMenuState, { kind: "emoji" }>;

const VIEWPORT_PADDING = 8;
const POPOVER_GAP = 6;
const MIN_BELOW_HEIGHT = 200;
const MAX_POPOVER_HEIGHT = 420;
const MAX_EMOJIS = 72;

const keepInsertMenuInViewport: FloatingMiddleware = {
  name: "keepInsertMenuInViewport",
  fn: ({ elements, rects }) => {
    const floating = elements.floating;
    const mobileToolbar = floating.ownerDocument.querySelector(".bn-mobile-formatting-toolbar");
    const toolbarTop = mobileToolbar?.getBoundingClientRect().top;
    const viewportHeight = window.visualViewport?.height ?? document.documentElement.clientHeight;
    const maxBottom = Math.min(viewportHeight, toolbarTop ?? viewportHeight) - VIEWPORT_PADDING;
    const clientWidth = document.documentElement.clientWidth;
    const width = Math.min(
      rects.floating.width || 280,
      Math.max(200, clientWidth - VIEWPORT_PADDING * 2),
    );
    const maxLeft = Math.max(VIEWPORT_PADDING, clientWidth - width - VIEWPORT_PADDING);
    const refRect = elements.reference.getBoundingClientRect();
    const offsetX = refRect.left - rects.reference.x;
    const offsetY = refRect.top - rects.reference.y;
    const spaceBelow = maxBottom - (refRect.bottom + POPOVER_GAP);
    const spaceAbove = refRect.top - POPOVER_GAP - VIEWPORT_PADDING;
    const placeAbove = spaceBelow < MIN_BELOW_HEIGHT && spaceAbove > spaceBelow;
    const availableHeight = Math.max(
      120,
      Math.min(MAX_POPOVER_HEIGHT, placeAbove ? spaceAbove : spaceBelow),
    );
    floating.style.setProperty("--popover-available-height", `${Math.floor(availableHeight)}px`);
    const nextHeight = Math.min(rects.floating.height || availableHeight, availableHeight);
    const viewportX = Math.max(VIEWPORT_PADDING, Math.min(refRect.left, maxLeft));
    const viewportY = placeAbove
      ? Math.max(VIEWPORT_PADDING, refRect.top - POPOVER_GAP - nextHeight)
      : Math.max(VIEWPORT_PADDING, refRect.bottom + POPOVER_GAP);
    return { x: viewportX - offsetX, y: viewportY - offsetY };
  },
};

const INSERT_MENU_MIDDLEWARE: PopoverFloatingOptions["middleware"] = [keepInsertMenuInViewport];
const POPOVER_FOCUS_MANAGER_PROPS = { disabled: true } as const;

function preventNonInputMouseDown(event: MouseEvent<HTMLElement>) {
  if (!(event.target instanceof HTMLInputElement)) {
    event.preventDefault();
  }
}

function isImeComposing(event: KeyboardEvent | ReactKeyboardEvent<HTMLElement>): boolean {
  if ("nativeEvent" in event) {
    return event.nativeEvent.isComposing || event.key === "Process";
  }
  return event.isComposing || event.key === "Process";
}

function filterEmojiItems(emojis: readonly FrimousseEmoji[], query: string): FrimousseEmoji[] {
  const normalized = normalizeCommandQuery(query);
  if (!normalized) return emojis.slice(0, MAX_EMOJIS);
  const matches: FrimousseEmoji[] = [];
  for (const item of emojis) {
    const labelHit = normalizeCommandQuery(item.label).includes(normalized);
    const tagHit = item.tags.some((tag) => normalizeCommandQuery(tag).includes(normalized));
    if (labelHit || tagHit) {
      matches.push(item);
      if (matches.length >= MAX_EMOJIS) break;
    }
  }
  return matches;
}

function useEmojiOptionClick(emoji: string, onPick: (emoji: string) => void) {
  return () => onPick(emoji);
}

function EmojiOptionButton({
  item,
  onPick,
}: {
  item: FrimousseEmoji;
  onPick: (emoji: string) => void;
}) {
  const handleClick = useEmojiOptionClick(item.emoji, onPick);
  return (
    <ComboboxItem
      value={`${item.emoji}-${item.label}`}
      className="bn-insert-emoji-item"
      aria-label={item.label}
      title={item.label}
      focusOnHover={false}
      setValueOnClick={false}
      render={<button type="button" aria-label={item.label} />}
      onClick={handleClick}
    >
      {item.emoji}
    </ComboboxItem>
  );
}

function useEmojiPickerHandlers(
  editor: VeyloEditor,
  state: EmojiMenuState,
  filtered: readonly FrimousseEmoji[],
  setQuery: (next: string) => void,
) {
  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    setQuery(event.currentTarget.value);
  };
  const onPick = (emoji: string) => {
    commitEditorEmojiInsert(editor, emoji, state.targetBlockId, state.mode);
    closeEditorInsertMenu(editor);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeEditorInsertMenu(editor);
      editor.focus();
      return;
    }
    if (event.key === "Enter" && filtered.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      onPick(filtered[0].emoji);
    }
  };
  return { onChange, onPick, onKeyDown };
}

function EditorEmojiPickerView({ editor, state }: { editor: VeyloEditor; state: EmojiMenuState }) {
  const [emojis, setEmojis] = useState<readonly FrimousseEmoji[] | null>(null);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    import("@blocknote/core/emoji-data")
      .then(({ loadFrimousseData }) => loadFrimousseData("ja"))
      .then((data) => {
        if (active) setEmojis(data.emojis);
        return;
      })
      .catch(() => {
        if (active) setEmojis([]);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  const filtered = emojis ? filterEmojiItems(emojis, query) : [];
  const { onChange, onPick, onKeyDown } = useEmojiPickerHandlers(editor, state, filtered, setQuery);

  return (
    <ComboboxProvider open virtualFocus={false}>
      <div className="bn-ak-menu bn-insert-emoji-picker">
        <input
          ref={inputRef}
          type="search"
          className="bn-insert-emoji-search"
          aria-label="絵文字を検索"
          placeholder="絵文字を検索"
          value={query}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
        {emojis === null ? (
          <output className="bn-insert-emoji-empty" aria-label="絵文字検索結果">
            読み込み中…
          </output>
        ) : filtered.length === 0 ? (
          <output className="bn-insert-emoji-empty" aria-label="絵文字検索結果">
            一致する絵文字がありません
          </output>
        ) : (
          <ComboboxList alwaysVisible aria-label="絵文字を選択" className="bn-insert-emoji-grid">
            {filtered.map((item) => (
              <EmojiOptionButton key={`${item.emoji}-${item.label}`} item={item} onPick={onPick} />
            ))}
          </ComboboxList>
        )}
      </div>
    </ComboboxProvider>
  );
}

function toCommandViews(editor: VeyloEditor): SlashMenuItemView[] {
  return getEditorBlockCommands(editor).map((command) => ({
    key: command.key,
    title: command.title,
    group: command.group,
    iconName: command.iconName,
    badge: command.badge,
    shortcut: command.shortcut,
    command,
  }));
}

function getNextCommandIndex(key: string, current: number, length: number): number | undefined {
  if (length <= 0) return undefined;
  if (key === "ArrowDown") return (current + 1) % length;
  if (key === "ArrowUp") return (current - 1 + length) % length;
  if (key === "PageDown") return length - 1;
  if (key === "PageUp") return 0;
  return undefined;
}

function useCommandNavigation({
  editor,
  targetBlockId,
  items,
  selectedIndex,
  setSelectedIndex,
}: {
  editor: VeyloEditor;
  targetBlockId: string;
  items: readonly SlashMenuItemView[];
  selectedIndex: number;
  setSelectedIndex: (next: number) => void;
}) {
  const selectCommand = (item: SlashMenuItemView) => {
    item.command?.execute(editor, targetBlockId);
    if (getEditorInsertMenuState(editor).kind === "commands") {
      closeEditorInsertMenu(editor);
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeEditorInsertMenu(editor);
        editor.focus();
        return;
      }
      const nextIdx = getNextCommandIndex(event.key, selectedIndex, items.length);
      if (nextIdx !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        setSelectedIndex(nextIdx);
        return;
      }
      if (event.key === "Enter" && items.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        selectCommand(items[selectedIndex]);
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  });

  return selectCommand;
}

function EditorCommandsMenuView({
  editor,
  targetBlockId,
}: {
  editor: VeyloEditor;
  targetBlockId: string;
}) {
  const [selectedIndex, setSelectedIndex] = useState(0);
  const items = toCommandViews(editor);
  const selectCommand = useCommandNavigation({
    editor,
    targetBlockId,
    items,
    selectedIndex,
    setSelectedIndex,
  });
  return (
    <EditorSlashMenuView items={items} selectedIndex={selectedIndex} onSelect={selectCommand} />
  );
}

function useCloseOnExternalFocus(editor: VeyloEditor, isOpen: boolean) {
  useEffect(() => {
    if (!isOpen) return;
    const handleFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (editor.domElement?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest(".bn-suggestion-menu, .bn-insert-emoji-picker")
      ) {
        return;
      }
      closeEditorInsertMenu(editor);
    };
    document.addEventListener("focusin", handleFocusIn, true);
    return () => document.removeEventListener("focusin", handleFocusIn, true);
  }, [editor, isOpen]);
}

function useInsertMenuFloatingOptions(
  editor: VeyloEditor,
): Omit<ComponentProps<typeof BlockPopover>, "blockId" | "children"> {
  return {
    useFloatingOptions: {
      open: true,
      placement: "bottom-start",
      strategy: "fixed",
      middleware: INSERT_MENU_MIDDLEWARE,
      onOpenChange: (open, _event, reason) => {
        if (open) return;
        closeEditorInsertMenu(editor);
        if (reason === "escape-key") editor.focus();
      },
    },
    focusManagerProps: POPOVER_FOCUS_MANAGER_PROPS,
    elementProps: {
      onMouseDownCapture: preventNonInputMouseDown,
      style: { zIndex: "var(--layer-popover)" },
    },
  };
}

/** Non-mutating command and emoji popover controller decoupled from BlockNote text selection. */
export function EditorInsertMenuController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const subscribe = (listener: () => void) => subscribeEditorInsertMenu(editor, listener);
  const getSnapshot = () => getEditorInsertMenuState(editor);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useCloseOnExternalFocus(editor, state.kind !== "closed");
  const floatingOptions = useInsertMenuFloatingOptions(editor);

  if (state.kind === "closed") return null;

  return (
    <BlockPopover
      blockId={state.targetBlockId}
      useFloatingOptions={floatingOptions.useFloatingOptions}
      focusManagerProps={floatingOptions.focusManagerProps}
      elementProps={floatingOptions.elementProps}
    >
      {state.kind === "commands" ? (
        <EditorCommandsMenuView
          key={state.targetBlockId}
          editor={editor}
          targetBlockId={state.targetBlockId}
        />
      ) : (
        <EditorEmojiPickerView
          key={`${state.targetBlockId}-${state.mode}`}
          editor={editor}
          state={state}
        />
      )}
    </BlockPopover>
  );
}
