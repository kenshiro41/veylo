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
  useExtensionState,
} from "@blocknote/react";
import { type MouseEvent, useEffect, useReducer, useRef } from "react";
import { currentDirectory, memberMention } from "@/application/pages/member-mention.client";
import { canTriggerMentionAtSelection } from "@/application/pages/page-links-model";
import { notifyMemberMention, useVault } from "@/application/vault.client";
import {
  closeEditorInsertMenu,
  commitEditorPageMentionInsert,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { useOptionClick } from "@/ui/editor/editor-insert-combobox.client";
import {
  buildMemberMentionCandidates,
  buildPageMentionCandidates,
  groupMentionCandidates,
  type MentionCandidateView,
} from "@/ui/editor/editor-mention-candidates";
import { Icon } from "@/ui/primitives/icon";
import { MemberAvatar } from "@/ui/primitives/member-avatar.client";
import floatingStyles from "@/ui/editor/editor-floating-ui.module.css";
import suggestionStyles from "@/ui/editor/editor-suggestion-menu.module.css";

export type { MentionCandidateView };

const IME_GUARDED_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Enter", "Escape"]);

function preventMouseDown(event: MouseEvent<HTMLElement>) {
  event.preventDefault();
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

export function MentionCandidateContent({ item }: { item: MentionCandidateView }) {
  return (
    <>
      <span className="bn-ak-suggestion-menu-item-section" data-position="left" aria-hidden="true">
        {item.member ? (
          <MemberAvatar
            seed={item.targetId}
            displayName={item.title}
            avatarUrl={item.member.avatarUrl}
          />
        ) : item.glyph ? (
          <span className="bn-mention-candidate-glyph">{item.glyph}</span>
        ) : (
          <Icon name={item.iconName ?? "note"} size={16} />
        )}
      </span>
      <span className="bn-ak-suggestion-menu-item-body">
        <span className="bn-ak-suggestion-menu-item-title">{item.title}</span>
        {item.subtext ? (
          <span className="bn-ak-suggestion-menu-item-subtitle">{item.subtext}</span>
        ) : null}
      </span>
      {item.badge ? (
        <span
          className="bn-ak-suggestion-menu-item-section bn-mention-candidate-badge"
          data-position="right"
        >
          {item.badge}
        </span>
      ) : null}
    </>
  );
}

function InlineMentionOption({
  item,
  index,
  isSelected,
  onSelect,
}: {
  item: MentionCandidateView;
  index: number;
  isSelected: boolean;
  onSelect: (item: MentionCandidateView) => void;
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
      data-page-id={item.group === "ページ" ? item.targetId : undefined}
      className="bn-ak-menu-item bn-suggestion-menu-item"
      aria-selected={isSelected}
      focusOnHover={false}
      setValueOnClick={false}
      onMouseDown={preventMouseDown}
      onClick={handleClick}
    >
      <MentionCandidateContent item={item} />
    </ComboboxItem>
  );
}

/**
 * Presentational `@` suggestion menu shared by inline `@` trigger and Storybook.
 * Structured by `MentionCandidateGroup` (`ページ` / `メンバー`).
 */
export function EditorMentionMenuView({
  items,
  selectedIndex,
  loadingState = "loaded",
  totalMatches,
  emptyLabel = "一致する候補がありません",
  ariaLabel = "メンション候補",
  onSelect,
  id = "bn-suggestion-menu",
}: {
  items: readonly MentionCandidateView[];
  selectedIndex: number | undefined;
  loadingState?: "loading-initial" | "loading" | "loaded";
  totalMatches?: number;
  emptyLabel?: string;
  ariaLabel?: string;
  onSelect: (item: MentionCandidateView) => void;
  id?: string;
}) {
  const groups = groupMentionCandidates(items);
  const showEmpty = items.length === 0 && (loadingState === "loaded" || loadingState === "loading");
  const showLoader = loadingState === "loading-initial" || loadingState === "loading";
  const truncated = totalMatches !== undefined && totalMatches > items.length;

  return (
    <ComboboxProvider open virtualFocus={false}>
      <div
        className={`bn-ak-menu bn-suggestion-menu bn-mention-menu ${floatingStyles.floatingMenu} ${suggestionStyles.suggestionMenu}`}
      >
        <ComboboxList
          id={id}
          alwaysVisible
          aria-label={ariaLabel}
          className="bn-suggestion-menu-list"
        >
          {groups.map((section) => (
            <ComboboxGroup key={section.group}>
              <ComboboxGroupLabel className="bn-ak-group-label">{section.group}</ComboboxGroupLabel>
              {section.entries.map(({ item, index }) => (
                <InlineMentionOption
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
        {truncated ? (
          <div className="bn-mention-menu-footer">
            上位 {items.length} 件を表示（全 {totalMatches} 件）
          </div>
        ) : null}
        <output className="bn-suggestion-menu-empty" aria-label="検索結果">
          {showEmpty ? emptyLabel : ""}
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

function useMentionSelectHandler(onItemClick?: (item: MentionCandidateView) => void) {
  return (item: MentionCandidateView) => onItemClick?.(item);
}

function EditorInlineMentionMenu({
  items,
  loadingState,
  selectedIndex,
  onItemClick,
}: SuggestionMenuProps<MentionCandidateView>) {
  const domElement = useEditorDOMElement();
  const hasMembers = items.some((item) => item.member);
  const navigated = useRef<MentionCandidateView[] | null>(null);
  useEffect(() => {
    if (!domElement) return;
    const guardImeKeys = (event: KeyboardEvent) => {
      if ((event.isComposing || event.key === "Process") && IME_GUARDED_KEYS.has(event.key)) {
        event.stopImmediatePropagation();
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") navigated.current = items;
      if (
        event.key === "Enter" &&
        navigated.current !== items &&
        items[selectedIndex ?? 0]?.duplicate
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    domElement.addEventListener("keydown", guardImeKeys, true);
    return () => domElement.removeEventListener("keydown", guardImeKeys, true);
  }, [domElement, items, selectedIndex]);

  const handleSelect = useMentionSelectHandler(onItemClick);
  return (
    <EditorMentionMenuView
      items={items}
      selectedIndex={selectedIndex}
      loadingState={loadingState}
      emptyLabel="一致する候補がありません"
      ariaLabel={hasMembers ? "メンション候補" : "ページをメンション"}
      onSelect={handleSelect}
    />
  );
}

const mentionMenuFloatingOptions = {
  useTransitionStylesProps: { duration: 0 },
  useTransitionStatusProps: { duration: 0 },
  focusManagerProps: { disabled: true },
  elementProps: {
    onMouseDownCapture: preventMouseDown,
    style: { zIndex: "var(--layer-popover)" },
  },
};

function shouldOpenMentionMenu(
  transaction: Parameters<
    NonNullable<Parameters<typeof SuggestionMenuController>[0]["shouldOpen"]>
  >[0],
): boolean {
  const state = useVault.getState();
  if (state.phase !== "open") return false;
  const { $from } = transaction.selection;
  const inCodeBlock = Boolean($from.parent.type.spec.code);
  const storedMarks = transaction.storedMarks ?? $from.marks();
  const activeMarkNames = storedMarks.map((mark) => mark.type.name);
  const offset = $from.parentOffset;
  const charBefore = offset > 0 ? $from.parent.textBetween(Math.max(0, offset - 1), offset) : "";
  return canTriggerMentionAtSelection({ inCodeBlock, activeMarkNames, charBefore });
}

function useMentionScope(editor: VeyloEditor, isOpen: boolean) {
  const [, refreshCandidates] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!isOpen) return;
    const initial = useVault.getState();
    const initialAccountId = initial.accountId;
    const initialWorkspaceId = initial.workspaceId;
    let previous = initial;
    return useVault.subscribe((next) => {
      const directory = currentDirectory(next);
      if (
        (currentDirectory(previous) && !directory) ||
        next.phase !== "open" ||
        next.accountId !== initialAccountId ||
        next.workspaceId !== initialWorkspaceId
      ) {
        editor.getExtension(SuggestionMenu)?.closeMenu();
      } else if (
        previous.items !== next.items ||
        previous.selected !== next.selected ||
        currentDirectory(previous) !== directory
      ) {
        // BlockNote reloads the current query when getItems changes.
        refreshCandidates();
      }
      previous = next;
    });
  }, [editor, isOpen]);
}

function useInlineMentionHandlers(editor: VeyloEditor) {
  const getItems = async (query: string): Promise<MentionCandidateView[]> => {
    const live = useVault.getState();
    if (live.phase !== "open" || !editor.isEditable) return [];
    const pages = buildPageMentionCandidates({
      items: live.items,
      selectedId: live.selected,
      query,
    }).candidates;
    const directory = currentDirectory(live);
    if (!directory) return pages;
    return [...buildMemberMentionCandidates(directory, query), ...pages];
  };

  const handleItemClick = (candidate: MentionCandidateView) => {
    const live = useVault.getState();
    if (live.phase !== "open") return;
    if (candidate.group === "メンバー") {
      const active = currentDirectory(live);
      if (
        !active ||
        !candidate.member ||
        active.members.get(candidate.targetId) !== candidate.member ||
        !editor.isEditable ||
        active.workspace.role === "viewer" ||
        !navigator.onLine
      ) {
        return;
      }
      editor.insertInlineContent([memberMention(active.workspace.id, candidate.targetId), " "]);
      editor.focus();
      if (live.selected) {
        // Delivery is best effort and must not interrupt editing.
        notifyMemberMention(active.workspace.id, live.selected, candidate.targetId).catch(() => {});
      }
      return;
    }
    const targetPage = live.items.find((entry) => entry.id === candidate.targetId);
    if (!targetPage) return;
    commitEditorPageMentionInsert(
      editor,
      targetPage,
      editor.getTextCursorPosition().block.id,
      "inline",
    );
  };

  return { getItems, handleItemClick };
}

/** Controller wiring `@` page mention suggestions with email/IME/code/link guards and lock teardown. */
export function EditorPageMentionController() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const suggestionState = useExtensionState(SuggestionMenu, { editor });
  const isMentionOpen = Boolean(suggestionState?.show && suggestionState.triggerCharacter === "@");

  useEffect(() => {
    if (isMentionOpen) closeEditorInsertMenu(editor);
  }, [editor, isMentionOpen]);

  useMentionScope(editor, isMentionOpen);
  const { getItems, handleItemClick } = useInlineMentionHandlers(editor);

  return (
    <SuggestionMenuController
      triggerCharacter="@"
      shouldOpen={shouldOpenMentionMenu}
      getItems={getItems}
      onItemClick={handleItemClick}
      suggestionMenuComponent={EditorInlineMentionMenu}
      floatingUIOptions={mentionMenuFloatingOptions}
    />
  );
}
