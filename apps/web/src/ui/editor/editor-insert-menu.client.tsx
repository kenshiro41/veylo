import {
  Combobox,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
  useComboboxStore,
} from "@ariakit/react";
import { BlockPopover, useBlockNoteEditor } from "@blocknote/react";
import {
  type ComponentProps,
  type MouseEvent,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import {
  closeEditorInsertMenu,
  type EditorInsertMenuState,
  filterEditorBlockCommands,
  getEditorBlockCommands,
  getEditorInsertMenuState,
  subscribeEditorInsertMenu,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { EditorEmojiPickerView } from "@/ui/editor/editor-emoji-picker.client";
import {
  closeAndRestoreInsertFocus,
  useInsertComboboxFocusAndKeys,
  useOptionClick,
} from "@/ui/editor/editor-insert-combobox.client";
import { EditorInlineMathInsertView } from "@/ui/editor/editor-math-popover.client";
import { EditorPagePickerView } from "@/ui/editor/editor-page-picker.client";
import {
  groupSlashItems,
  SlashMenuItemContent,
  type SlashMenuItemView,
} from "@/ui/editor/editor-slash-menu.client";
import { readVisualViewportMetrics } from "@/ui/hooks/use-visual-viewport";
import floatingStyles from "@/ui/editor/editor-floating-ui.module.css";
import suggestionStyles from "@/ui/editor/editor-suggestion-menu.module.css";

type PopoverFloatingOptions = NonNullable<
  ComponentProps<typeof BlockPopover>["useFloatingOptions"]
>;
type FloatingMiddleware = NonNullable<PopoverFloatingOptions["middleware"]>[number];
type OpenInsertMenuState = Exclude<EditorInsertMenuState, { kind: "closed" }>;
type CommandsMenuState = Extract<EditorInsertMenuState, { kind: "commands" }>;

const VIEWPORT_PADDING = 8;
const POPOVER_GAP = 6;
const MIN_BELOW_HEIGHT = 200;
const MAX_POPOVER_HEIGHT = 420;
const INSERT_MENU_POPOVER_SELECTOR =
  ".bn-suggestion-menu, .bn-insert-emoji-picker, .bn-math-popover";

const keepInsertMenuInViewport: FloatingMiddleware = {
  name: "keepInsertMenuInViewport",
  fn: ({ elements, rects }) => {
    const floating = elements.floating;
    const vv = readVisualViewportMetrics();
    const minLeft = vv.left + VIEWPORT_PADDING;
    const maxRight = vv.left + vv.width - VIEWPORT_PADDING;
    const minTop = vv.top + VIEWPORT_PADDING;
    const mobileToolbar = floating.ownerDocument.querySelector(
      '.bn-mobile-formatting-toolbar, [data-testid="compact-editor-dock"]',
    );
    const toolbarTop = mobileToolbar?.getBoundingClientRect().top;
    const rawBottom = vv.top + vv.height;
    const maxBottom = Math.min(rawBottom, toolbarTop ?? rawBottom) - VIEWPORT_PADDING;
    const availableWidth = Math.max(200, maxRight - minLeft);
    const width = Math.min(rects.floating.width || 280, availableWidth);
    const maxLeft = Math.max(minLeft, maxRight - width);
    const refRect = elements.reference.getBoundingClientRect();
    const offsetX = refRect.left - rects.reference.x;
    const offsetY = refRect.top - rects.reference.y;
    const spaceBelow = maxBottom - (refRect.bottom + POPOVER_GAP);
    const spaceAbove = refRect.top - POPOVER_GAP - minTop;
    const placeAbove = spaceBelow < MIN_BELOW_HEIGHT && spaceAbove > spaceBelow;
    const availableHeight = Math.max(
      120,
      Math.min(MAX_POPOVER_HEIGHT, placeAbove ? spaceAbove : spaceBelow),
    );
    floating.style.setProperty("--popover-available-height", `${Math.floor(availableHeight)}px`);
    const nextHeight = Math.min(rects.floating.height || availableHeight, availableHeight);
    const viewportX = Math.max(minLeft, Math.min(refRect.left, maxLeft));
    const viewportY = placeAbove
      ? Math.max(minTop, refRect.top - POPOVER_GAP - nextHeight)
      : Math.max(minTop, Math.min(refRect.bottom + POPOVER_GAP, maxBottom - nextHeight));
    return { x: viewportX - offsetX, y: viewportY - offsetY };
  },
};

const INSERT_MENU_MIDDLEWARE: PopoverFloatingOptions["middleware"] = [keepInsertMenuInViewport];
const POPOVER_FOCUS_MANAGER_PROPS = { disabled: true } as const;
const POPOVER_DISMISS_PROPS = { escapeKey: false } as const;

function preventNonInputMouseDown(event: MouseEvent<HTMLElement>) {
  if (!(event.target instanceof HTMLInputElement)) {
    event.preventDefault();
  }
}

function getBlockDomElement(editor: VeyloEditor, blockId: string): HTMLElement | null {
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(blockId) : blockId;
  const el = editor.domElement?.querySelector(`[data-id="${escaped}"]`);
  return el instanceof HTMLElement ? el : null;
}

function useCommandSelectHandler(editor: VeyloEditor, targetBlockId: string) {
  return (item: SlashMenuItemView) => {
    item.command?.execute(editor, targetBlockId);
    if (getEditorInsertMenuState(editor).kind === "commands") {
      closeEditorInsertMenu(editor);
    }
  };
}

function InsertCommandOption({
  item,
  onSelect,
}: {
  item: SlashMenuItemView;
  onSelect: (item: SlashMenuItemView) => void;
}) {
  const handleClick = useOptionClick(item, onSelect);
  return (
    <ComboboxItem
      value={item.key}
      className="bn-ak-menu-item bn-suggestion-menu-item"
      aria-keyshortcuts={item.shortcut || undefined}
      focusOnHover={false}
      hideOnClick={false}
      setValueOnClick={false}
      selectValueOnClick={false}
      onClick={handleClick}
    >
      <SlashMenuItemContent item={item} />
    </ComboboxItem>
  );
}

function EditorCommandsMenuView({
  editor,
  state,
}: {
  editor: VeyloEditor;
  state: CommandsMenuState;
}) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({ open: true, setInputValue: setQuery });
  const { inputRef, composing, startComposition, endComposition, onKeyDown } =
    useInsertComboboxFocusAndKeys({ editor, returnFocusTo: state.returnFocusTo });

  const filtered = filterEditorBlockCommands(getEditorBlockCommands(editor), query);
  const items: SlashMenuItemView[] = filtered.map((command) => ({
    key: command.key,
    title: command.title,
    group: command.group,
    iconName: command.iconName,
    badge: command.badge,
    shortcut: command.shortcut,
    command,
  }));
  const groups = groupSlashItems(items);
  const onSelect = useCommandSelectHandler(editor, state.targetBlockId);

  return (
    <ComboboxProvider store={combobox}>
      <div
        className={`bn-ak-menu bn-suggestion-menu ${floatingStyles.floatingMenu} ${suggestionStyles.suggestionMenu}`}
      >
        <Combobox
          ref={inputRef}
          aria-label="ブロックを検索"
          placeholder="ブロックを検索"
          autoSelect="always"
          className="bn-insert-menu-search"
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onBlur={endComposition}
          onKeyDown={onKeyDown}
        />
        <ComboboxList
          id="bn-insert-menu"
          alwaysVisible
          aria-label="ブロックを挿入"
          className="bn-suggestion-menu-list"
        >
          {groups.map((section) => (
            <ComboboxGroup key={section.group}>
              <ComboboxGroupLabel className="bn-ak-group-label">{section.group}</ComboboxGroupLabel>
              {section.entries.map(({ item }) => (
                <InsertCommandOption key={item.key} item={item} onSelect={onSelect} />
              ))}
            </ComboboxGroup>
          ))}
        </ComboboxList>
        <output className="bn-suggestion-menu-empty" aria-label="検索結果">
          {composing || items.length > 0 ? "" : "一致するブロックがありません"}
        </output>
      </div>
    </ComboboxProvider>
  );
}

function isTargetInvalidated(
  editor: VeyloEditor,
  state: OpenInsertMenuState,
  initialElement: HTMLElement | null,
  initialParentId: string | null,
): boolean {
  if (!editor.getBlock(state.targetBlockId)) return true;
  if (initialElement && !initialElement.isConnected) return true;
  const currentParentId = editor.getParentBlock(state.targetBlockId)?.id ?? null;
  if (currentParentId !== initialParentId) return true;
  if (
    (state.kind === "emoji" || state.kind === "page" || state.kind === "inline_math") &&
    state.mode === "inline"
  ) {
    return editor.getTextCursorPosition().block.id !== state.targetBlockId;
  }
  return false;
}

function useInvalidateMissingTarget(editor: VeyloEditor, state: EditorInsertMenuState) {
  const kind = state.kind;
  const targetBlockId = state.kind === "closed" ? undefined : state.targetBlockId;
  const mode =
    state.kind === "emoji" || state.kind === "page" || state.kind === "inline_math"
      ? state.mode
      : undefined;

  useEffect(() => {
    if (kind === "closed" || !targetBlockId) return;
    const activeState: OpenInsertMenuState =
      (kind === "emoji" || kind === "page" || kind === "inline_math") && mode
        ? { kind, targetBlockId, mode }
        : { kind: "commands", targetBlockId };
    const initialElement = getBlockDomElement(editor, targetBlockId);
    const initialParentId = editor.getParentBlock(targetBlockId)?.id ?? null;

    const validate = () => {
      if (!isTargetInvalidated(editor, activeState, initialElement, initialParentId)) return;
      const menuFocused =
        document.activeElement instanceof Element &&
        document.activeElement.closest(INSERT_MENU_POPOVER_SELECTOR) !== null;
      closeEditorInsertMenu(editor);
      if (menuFocused) editor.focus();
    };

    validate();
    const unsubscribeChange = editor.onChange(validate, true);
    const unsubscribeSelection =
      mode === "inline" ? editor.onSelectionChange(validate, true) : undefined;
    return () => {
      unsubscribeChange();
      unsubscribeSelection?.();
    };
  }, [editor, kind, mode, targetBlockId]);
}

function isElementInPopover(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(INSERT_MENU_POPOVER_SELECTOR) !== null;
}

function useCloseOnExternalFocus(editor: VeyloEditor, isOpen: boolean) {
  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const handleFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Node) || isElementInPopover(event.target)) return;
      closeEditorInsertMenu(editor);
    };
    const handleFocusOut = (event: FocusEvent) => {
      if (!isElementInPopover(event.target) || event.relatedTarget !== null) return;
      queueMicrotask(() => {
        if (active && !isElementInPopover(document.activeElement)) {
          closeEditorInsertMenu(editor);
        }
      });
    };
    document.addEventListener("focusin", handleFocusIn, true);
    document.addEventListener("focusout", handleFocusOut, true);
    return () => {
      active = false;
      document.removeEventListener("focusin", handleFocusIn, true);
      document.removeEventListener("focusout", handleFocusOut, true);
    };
  }, [editor, isOpen]);
}

function useInsertMenuFloatingOptions(
  editor: VeyloEditor,
  returnFocusTo: HTMLElement | null | undefined,
): Omit<ComponentProps<typeof BlockPopover>, "blockId" | "children"> {
  return {
    useFloatingOptions: {
      open: true,
      placement: "bottom-start",
      strategy: "fixed",
      middleware: INSERT_MENU_MIDDLEWARE,
      onOpenChange: (open, _event, reason) => {
        if (open) return;
        if (reason === "escape-key") closeAndRestoreInsertFocus(editor, returnFocusTo);
        else closeEditorInsertMenu(editor);
      },
    },
    useDismissProps: POPOVER_DISMISS_PROPS,
    focusManagerProps: POPOVER_FOCUS_MANAGER_PROPS,
    elementProps: {
      onMouseDownCapture: preventNonInputMouseDown,
      style: { zIndex: "var(--layer-popover)" },
    },
  };
}

/** Non-mutating, searchable command and emoji popover controller decoupled from text cursor. */
export function EditorInsertMenuController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const subscribe = (listener: () => void) => subscribeEditorInsertMenu(editor, listener);
  const getSnapshot = () => getEditorInsertMenuState(editor);
  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useInvalidateMissingTarget(editor, state);
  useCloseOnExternalFocus(editor, state.kind !== "closed");
  const returnFocusTo = state.kind === "closed" ? null : state.returnFocusTo;
  const floatingOptions = useInsertMenuFloatingOptions(editor, returnFocusTo);

  if (state.kind === "closed") return null;

  return (
    <BlockPopover
      blockId={state.targetBlockId}
      useFloatingOptions={floatingOptions.useFloatingOptions}
      useDismissProps={floatingOptions.useDismissProps}
      focusManagerProps={floatingOptions.focusManagerProps}
      elementProps={floatingOptions.elementProps}
    >
      {state.kind === "commands" ? (
        <EditorCommandsMenuView key={state.targetBlockId} editor={editor} state={state} />
      ) : state.kind === "page" ? (
        <EditorPagePickerView
          key={`page-${state.targetBlockId}-${state.mode}`}
          editor={editor}
          state={state}
        />
      ) : state.kind === "inline_math" ? (
        <EditorInlineMathInsertView
          key={`math-${state.targetBlockId}-${state.mode}`}
          editor={editor}
          state={state}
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
