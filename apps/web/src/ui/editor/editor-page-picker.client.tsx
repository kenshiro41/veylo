import {
  Combobox,
  ComboboxGroup,
  ComboboxGroupLabel,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
  useComboboxStore,
} from "@ariakit/react";
import { useEffect, useState } from "react";
import { useVault } from "@/application/vault.client";
import {
  closeEditorInsertMenu,
  commitEditorPageMentionInsert,
  type EditorInsertMenuState,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import {
  useInsertComboboxFocusAndKeys,
  useOptionClick,
} from "@/ui/editor/editor-insert-combobox.client";
import {
  buildPageMentionCandidates,
  type MentionCandidateView,
} from "@/ui/editor/editor-mention-candidates";
import { MentionCandidateContent } from "@/ui/editor/editor-mention-menu.client";
import floatingStyles from "@/ui/editor/editor-floating-ui.module.css";
import suggestionStyles from "@/ui/editor/editor-suggestion-menu.module.css";

type PagePickerMenuState = Extract<EditorInsertMenuState, { kind: "page" }>;

function usePagePickHandler(editor: VeyloEditor, state: PagePickerMenuState) {
  return (targetId: string) => {
    const live = useVault.getState();
    if (live.phase !== "open") {
      closeEditorInsertMenu(editor);
      return;
    }
    const targetPage = live.items.find((entry) => entry.id === targetId);
    if (!targetPage) return;
    commitEditorPageMentionInsert(editor, targetPage, state.targetBlockId, state.mode);
    closeEditorInsertMenu(editor);
  };
}

function useVaultDismissPagePicker(editor: VeyloEditor) {
  useEffect(() => {
    const initial = useVault.getState();
    const initialAccountId = initial.accountId;
    const initialWorkspaceId = initial.workspaceId;
    return useVault.subscribe((next) => {
      if (
        next.phase !== "open" ||
        next.accountId !== initialAccountId ||
        next.workspaceId !== initialWorkspaceId
      ) {
        closeEditorInsertMenu(editor);
      }
    });
  }, [editor]);
}

function InsertPageOption({
  item,
  onPick,
}: {
  item: MentionCandidateView;
  onPick: (targetId: string) => void;
}) {
  const handleClick = useOptionClick(item.targetId, onPick);
  return (
    <ComboboxItem
      value={item.key}
      data-page-id={item.targetId}
      className="bn-ak-menu-item bn-suggestion-menu-item"
      focusOnHover={false}
      hideOnClick={false}
      setValueOnClick={false}
      selectValueOnClick={false}
      onClick={handleClick}
    >
      <MentionCandidateContent item={item} />
    </ComboboxItem>
  );
}

/** Searchable page picker inside `+` / Slash insert popover owning its own Ariakit Combobox focus. */
export function EditorPagePickerView({
  editor,
  state,
}: {
  editor: VeyloEditor;
  state: PagePickerMenuState;
}) {
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({ open: true, setInputValue: setQuery });
  const { inputRef, composing, startComposition, endComposition, onKeyDown } =
    useInsertComboboxFocusAndKeys({ editor, returnFocusTo: state.returnFocusTo });

  const phase = useVault((s) => s.phase);
  const items = useVault((s) => (s.phase === "open" ? s.items : []));
  const selectedId = useVault((s) => (s.phase === "open" ? s.selected : null));

  useVaultDismissPagePicker(editor);
  const onPick = usePagePickHandler(editor, state);
  const { candidates, totalMatches } =
    phase === "open"
      ? buildPageMentionCandidates({ items, selectedId, query })
      : { candidates: [], totalMatches: 0 };

  const emptyText =
    composing || candidates.length > 0
      ? ""
      : items.length === 0 && !query.trim()
        ? "ページがありません"
        : "一致するページがありません";

  return (
    <ComboboxProvider store={combobox}>
      <div
        className={`bn-ak-menu bn-suggestion-menu bn-mention-menu ${floatingStyles.floatingMenu} ${suggestionStyles.suggestionMenu}`}
      >
        <Combobox
          ref={inputRef}
          aria-label="リンク先のページを検索"
          placeholder="ページを検索"
          autoSelect="always"
          className="bn-insert-menu-search"
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onBlur={endComposition}
          onKeyDown={onKeyDown}
        />
        <ComboboxList
          id="bn-insert-page-menu"
          alwaysVisible
          aria-label="リンク先のページを選択"
          className="bn-suggestion-menu-list"
        >
          <ComboboxGroup>
            <ComboboxGroupLabel className="bn-ak-group-label">ページ</ComboboxGroupLabel>
            {candidates.map((item) => (
              <InsertPageOption key={item.key} item={item} onPick={onPick} />
            ))}
          </ComboboxGroup>
        </ComboboxList>
        {totalMatches > candidates.length ? (
          <div className="bn-mention-menu-footer">
            上位 {candidates.length} 件を表示（全 {totalMatches} 件）
          </div>
        ) : null}
        <output className="bn-suggestion-menu-empty" aria-label="ページ検索結果">
          {emptyText}
        </output>
      </div>
    </ComboboxProvider>
  );
}
