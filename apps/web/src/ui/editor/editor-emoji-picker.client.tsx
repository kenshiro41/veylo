import {
  Combobox,
  ComboboxItem,
  ComboboxList,
  ComboboxProvider,
  useComboboxStore,
} from "@ariakit/react";
import type { FrimousseEmoji } from "@blocknote/core/emoji-data";
import { type ReactNode, useEffect, useState } from "react";
import { normalizeCommandQuery } from "@/ui/editor/editor-command-filter";
import {
  closeEditorInsertMenu,
  commitEditorEmojiInsert,
  type EditorInsertMenuState,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import {
  closeAndRestoreInsertFocus,
  useComboboxFocusAndKeys,
  useOptionClick,
} from "@/ui/editor/editor-insert-combobox.client";
import floatingStyles from "@/ui/editor/editor-floating-ui.module.css";
import suggestionStyles from "@/ui/editor/editor-suggestion-menu.module.css";

type EmojiMenuState = Extract<EditorInsertMenuState, { kind: "emoji" }>;

const MAX_EMOJIS = 72;

function filterEmojiItems(emojis: readonly FrimousseEmoji[], query: string): FrimousseEmoji[] {
  const normalized = normalizeCommandQuery(query);
  if (!normalized) return emojis.slice(0, MAX_EMOJIS);
  const matches: FrimousseEmoji[] = [];
  for (const item of emojis) {
    const labelHit = normalizeCommandQuery(item.label).includes(normalized);
    const tagHit = item.tags.some((tag) => normalizeCommandQuery(tag).includes(normalized));
    if (item.emoji === normalized || labelHit || tagHit) {
      matches.push(item);
      if (matches.length >= MAX_EMOJIS) break;
    }
  }
  return matches;
}

function getEmojiStatusText(
  emojis: readonly FrimousseEmoji[] | null,
  filteredCount: number,
  composing: boolean,
): string {
  if (emojis === null) return "読み込み中…";
  if (!composing && filteredCount === 0) return "一致する絵文字がありません";
  return "";
}

function useEmojiPickHandlers(editor: VeyloEditor, state: EmojiMenuState) {
  const onPick = (emoji: string) => {
    commitEditorEmojiInsert(editor, emoji, state.targetBlockId, state.mode);
    closeEditorInsertMenu(editor);
  };
  const onEscape = () => closeAndRestoreInsertFocus(editor, state.returnFocusTo);
  return { onPick, onEscape };
}

function EmojiOptionButton({
  item,
  onPick,
}: {
  item: FrimousseEmoji;
  onPick: (emoji: string) => void;
}) {
  const handleClick = useOptionClick(item.emoji, onPick);
  return (
    <ComboboxItem
      value={`${item.emoji}-${item.label}`}
      className="bn-insert-emoji-item"
      aria-label={item.label}
      title={item.label}
      focusOnHover={false}
      hideOnClick={false}
      setValueOnClick={false}
      selectValueOnClick={false}
      onClick={handleClick}
    >
      {item.emoji}
    </ComboboxItem>
  );
}

/** Lazy-loaded Japanese/English emoji picker owning its own Ariakit Combobox focus boundary. */
export function EditorEmojiPickerView({
  editor,
  state,
}: {
  editor: VeyloEditor;
  state: EmojiMenuState;
}) {
  const { onPick, onEscape } = useEmojiPickHandlers(editor, state);
  return <EmojiPicker onPick={onPick} onEscape={onEscape} />;
}

export default function EmojiPicker({
  onPick,
  onEscape,
  maxLength,
  children,
}: {
  onPick: (emoji: string) => void;
  onEscape?: () => void;
  maxLength?: number;
  children?: ReactNode;
}) {
  const [emojis, setEmojis] = useState<readonly FrimousseEmoji[] | null>(null);
  const [query, setQuery] = useState("");
  const combobox = useComboboxStore({ open: true, setInputValue: setQuery });
  const { inputRef, composing, startComposition, endComposition, onKeyDown } =
    useComboboxFocusAndKeys(onEscape);

  useEffect(() => {
    let active = true;
    import("@blocknote/core/emoji-data")
      .then(({ loadFrimousseData }) => loadFrimousseData("ja"))
      .then((data) => {
        if (!active) return;
        setEmojis(
          maxLength === undefined
            ? data.emojis
            : data.emojis.filter(({ emoji }) => emoji.length <= maxLength),
        );
        return;
      })
      .catch(() => {
        if (active) setEmojis([]);
      });
    return () => {
      active = false;
    };
  }, [maxLength]);

  const filtered = emojis ? filterEmojiItems(emojis, query) : [];

  return (
    <ComboboxProvider store={combobox}>
      <div
        className={`bn-ak-menu bn-insert-emoji-picker ${floatingStyles.floatingMenu} ${suggestionStyles.emojiPicker}`}
      >
        <Combobox
          ref={inputRef}
          aria-label="絵文字を検索"
          placeholder="絵文字を検索"
          autoSelect="always"
          className="bn-insert-emoji-search"
          onCompositionStart={startComposition}
          onCompositionEnd={endComposition}
          onBlur={endComposition}
          onKeyDown={onKeyDown}
        />
        <ComboboxList alwaysVisible aria-label="絵文字を選択" className="bn-insert-emoji-grid">
          {filtered.map((item) => (
            <EmojiOptionButton key={`${item.emoji}-${item.label}`} item={item} onPick={onPick} />
          ))}
        </ComboboxList>
        <output className="bn-insert-emoji-empty" aria-label="絵文字検索結果">
          {getEmojiStatusText(emojis, filtered.length, composing)}
        </output>
        {children}
      </div>
    </ComboboxProvider>
  );
}
