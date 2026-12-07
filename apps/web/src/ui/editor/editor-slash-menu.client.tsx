import {
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
} from "@ariakit/react";
import { SuggestionMenu } from "@blocknote/core/extensions";
import {
  SuggestionMenuController,
  type SuggestionMenuProps,
  useBlockNoteEditor,
  useEditorDOMElement,
  useExtension,
  useExtensionState,
} from "@blocknote/react";
import { type ComponentProps, type MouseEvent, useEffect, useRef } from "react";
import {
  cancelEditorInsertMenu,
  consumePendingInsertTarget,
  type EditorBlockCommand,
  type EditorCommandGroup,
  filterEditorBlockCommands,
  getEditorBlockCommands,
  suppressInsertMenuRestore,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { Icon, type IconName } from "@/ui/primitives/icon";

export type SlashMenuItemView = {
  key: string;
  title: string;
  group: EditorCommandGroup;
  iconName: IconName;
  badge?: string;
  shortcut?: string;
  subtext?: string;
  command?: EditorBlockCommand;
};

type SlashMenuGroup = {
  group: EditorCommandGroup;
  entries: { item: SlashMenuItemView; index: number }[];
};

const IME_GUARDED_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Enter", "Escape"]);

function preventMouseDown(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
}

function groupSlashItems(items: readonly SlashMenuItemView[]): SlashMenuGroup[] {
  const groups: SlashMenuGroup[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const last = groups.at(-1);
    if (last && last.group === item.group) {
      last.entries.push({ item, index });
    } else {
      groups.push({ group: item.group, entries: [{ item, index }] });
    }
  }
  return groups;
}

function useOptionClick(item: SlashMenuItemView, onSelect: (item: SlashMenuItemView) => void) {
  return () => onSelect(item);
}

function scrollOptionIntoList(option: HTMLElement) {
  const list = option.closest(".bn-suggestion-menu-list");
  if (!(list instanceof HTMLElement)) return;
  const optionRect = option.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();
  if (optionRect.top < listRect.top) {
    list.scrollTop -= listRect.top - optionRect.top;
  } else if (optionRect.bottom > listRect.bottom) {
    list.scrollTop += optionRect.bottom - listRect.bottom;
  }
}

function SlashMenuOption({
  item,
  index,
  isSelected,
  onSelect,
}: {
  item: SlashMenuItemView;
  index: number;
  isSelected: boolean;
  onSelect: (item: SlashMenuItemView) => void;
}) {
  const optionRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (isSelected && optionRef.current) scrollOptionIntoList(optionRef.current);
  }, [isSelected]);
  const handleClick = useOptionClick(item, onSelect);

  return (
    <ComboboxItem
      ref={optionRef}
      id={`bn-suggestion-menu-item-${index}`}
      value={item.key}
      className="bn-ak-menu-item bn-suggestion-menu-item"
      aria-selected={isSelected}
      aria-keyshortcuts={item.shortcut || undefined}
      focusOnHover={false}
      setValueOnClick={false}
      onMouseDown={preventMouseDown}
      onClick={handleClick}
    >
      <span className="bn-ak-suggestion-menu-item-section" data-position="left" aria-hidden="true">
        <Icon name={item.iconName} size={16} />
      </span>
      <span className="bn-ak-suggestion-menu-item-body">
        <span className="bn-ak-suggestion-menu-item-title">{item.title}</span>
        {item.subtext ? (
          <span className="bn-ak-suggestion-menu-item-subtitle">{item.subtext}</span>
        ) : null}
      </span>
      {item.badge ? (
        <kbd
          className="bn-ak-suggestion-menu-item-section bn-suggestion-menu-shortcut"
          data-position="right"
          aria-hidden="true"
        >
          {item.badge}
        </kbd>
      ) : null}
    </ComboboxItem>
  );
}

/** Presentational Slash Menu shared by Editor and Storybook. */
export function EditorSlashMenuView({
  items,
  selectedIndex,
  loadingState = "loaded",
  onSelect,
  id = "bn-suggestion-menu",
}: {
  items: readonly SlashMenuItemView[];
  selectedIndex: number | undefined;
  loadingState?: "loading-initial" | "loading" | "loaded";
  onSelect: (item: SlashMenuItemView) => void;
  id?: string;
}) {
  const groups = groupSlashItems(items);
  const showEmpty = items.length === 0 && (loadingState === "loaded" || loadingState === "loading");
  const showLoader = loadingState === "loading-initial" || loadingState === "loading";

  return (
    <ComboboxProvider open virtualFocus={false}>
      <div className="bn-ak-menu bn-suggestion-menu">
        <ComboboxList
          id={id}
          alwaysVisible
          aria-label="ブロックを挿入"
          className="bn-suggestion-menu-list"
        >
          {groups.map((section) => (
            <ComboboxGroup key={section.group}>
              <ComboboxGroupLabel className="bn-ak-group-label">{section.group}</ComboboxGroupLabel>
              {section.entries.map(({ item, index }) => (
                <SlashMenuOption
                  key={item.key}
                  item={item}
                  index={index}
                  isSelected={index === selectedIndex}
                  onSelect={onSelect}
                />
              ))}
            </ComboboxGroup>
          ))}
        </ComboboxList>
        <output className="bn-suggestion-menu-empty" aria-label="検索結果">
          {showEmpty ? "一致するブロックがありません" : ""}
        </output>
        {showLoader ? (
          <div className="bn-suggestion-menu-loader" aria-hidden="true">
            <Icon name="loader" size={16} />
          </div>
        ) : null}
      </div>
    </ComboboxProvider>
  );
}

function useSlashSelectHandler(onItemClick?: (item: SlashMenuItemView) => void) {
  return (item: SlashMenuItemView) => onItemClick?.(item);
}

/** BlockNote Slash Menu adapter that protects IME composition keys. */
function EditorSlashMenu({
  items,
  loadingState,
  selectedIndex,
  onItemClick,
}: SuggestionMenuProps<SlashMenuItemView>) {
  const domElement = useEditorDOMElement();
  useEffect(() => {
    if (!domElement) return;
    const guardImeKeys = (event: KeyboardEvent) => {
      if ((event.isComposing || event.key === "Process") && IME_GUARDED_KEYS.has(event.key)) {
        event.stopImmediatePropagation();
      }
    };
    domElement.addEventListener("keydown", guardImeKeys, true);
    return () => domElement.removeEventListener("keydown", guardImeKeys, true);
  }, [domElement]);

  const handleSelect = useSlashSelectHandler(onItemClick);
  return (
    <EditorSlashMenuView
      items={items}
      selectedIndex={selectedIndex}
      loadingState={loadingState}
      onSelect={handleSelect}
    />
  );
}

function useSlashMenuFloatingOptions(
  editor: VeyloEditor,
  suggestionMenu: ReturnType<typeof useExtension<typeof SuggestionMenu>>,
): NonNullable<ComponentProps<typeof SuggestionMenuController>["floatingUIOptions"]> {
  return {
    focusManagerProps: { disabled: true },
    useFloatingOptions: {
      onOpenChange: (open, _event, reason) => {
        if (open) return;
        if (reason !== "escape-key") suppressInsertMenuRestore(editor);
        suggestionMenu.closeMenu();
      },
    },
    elementProps: {
      onMouseDownCapture: preventMouseDown,
      style: { zIndex: "var(--layer-popover)" },
    },
  };
}

function shouldOpenSlashMenu(
  transaction: Parameters<
    NonNullable<Parameters<typeof SuggestionMenuController>[0]["shouldOpen"]>
  >[0],
) {
  return !transaction.selection.$from.parent.type.isInGroup("tableContent");
}

function useSlashMenuHandlers(editor: VeyloEditor) {
  const getItems = async (query: string): Promise<SlashMenuItemView[]> => {
    const filtered = filterEditorBlockCommands(getEditorBlockCommands(editor), query);
    return filtered.map((command) => ({
      key: command.key,
      title: command.title,
      group: command.group,
      iconName: command.iconName,
      badge: command.badge,
      shortcut: command.shortcut,
      command,
    }));
  };

  const handleItemClick = (item: SlashMenuItemView) => {
    const targetBlockId = consumePendingInsertTarget(editor);
    item.command?.execute(editor, targetBlockId);
  };

  return { getItems, handleItemClick };
}

/** Controller wiring `/` and mobile `+` through the shared non-mutating command contract. */
export function EditorSlashMenuController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const domElement = useEditorDOMElement();
  const suggestionMenu = useExtension(SuggestionMenu, { editor });
  const suggestionState = useExtensionState(SuggestionMenu, { editor });
  const wasOpenRef = useRef(false);

  const isSlashOpen = Boolean(suggestionState?.show && suggestionState.triggerCharacter === "/");
  useEffect(() => {
    if (wasOpenRef.current && !isSlashOpen) cancelEditorInsertMenu(editor);
    wasOpenRef.current = isSlashOpen;
  }, [editor, isSlashOpen]);

  useEffect(() => {
    if (!isSlashOpen) return;
    const handlePointerOrBlur = () => suppressInsertMenuRestore(editor);
    const unsubscribeSelection = editor.onSelectionChange(() => {
      if (!suggestionMenu.shown()) suppressInsertMenuRestore(editor);
    });
    domElement?.addEventListener("pointerdown", handlePointerOrBlur, true);
    domElement?.addEventListener("blur", handlePointerOrBlur);
    return () => {
      unsubscribeSelection();
      domElement?.removeEventListener("pointerdown", handlePointerOrBlur, true);
      domElement?.removeEventListener("blur", handlePointerOrBlur);
    };
  }, [domElement, editor, isSlashOpen, suggestionMenu]);

  const { getItems, handleItemClick } = useSlashMenuHandlers(editor);
  const floatingUIOptions = useSlashMenuFloatingOptions(editor, suggestionMenu);

  return (
    <SuggestionMenuController
      triggerCharacter="/"
      shouldOpen={shouldOpenSlashMenu}
      getItems={getItems}
      onItemClick={handleItemClick}
      suggestionMenuComponent={EditorSlashMenu}
      floatingUIOptions={floatingUIOptions}
    />
  );
}
