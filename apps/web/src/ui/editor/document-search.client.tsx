import {
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/document-search.module.css";

export { PageTitleInput } from "@/ui/editor/page-title-input.client";

export type DocumentSearchBarProps = {
  query: string;
  activeIndex: number;
  total: number;
  inputRef?: RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
  canReplace?: boolean;
  replaceOpen?: boolean;
  replacement?: string;
  replaceNotice?: string;
  canReplaceCurrent?: boolean;
  canReplaceAll?: boolean;
  replaceInputRef?: RefObject<HTMLInputElement | null>;
  onToggleReplace?: () => void;
  onReplacementChange?: (value: string) => void;
  onReplaceCurrent?: () => void;
  onReplaceAll?: () => void;
};

function formatCount(query: string, activeIndex: number, total: number): string {
  if (query.length === 0) return "";
  if (total === 0) return "0 / 0";
  return `${activeIndex + 1} / ${total}`;
}

function formatAnnouncement(input: {
  query: string;
  activeIndex: number;
  total: number;
  composing: boolean;
  replaceNotice: string;
}): string {
  if (input.composing) return "";
  if (input.replaceNotice) return input.replaceNotice;
  if (input.query.length === 0) return "";
  if (input.total === 0) return "一致なし";
  return `${input.total}件中 ${input.activeIndex + 1}件目`;
}

function useSearchBarInput({
  total,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
}: Pick<DocumentSearchBarProps, "total" | "onQueryChange" | "onNext" | "onPrev" | "onClose">) {
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  const barRef = useRef<HTMLElement>(null);
  const onCloseRef = useRef(onClose);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const handleBarKeyDown = (event: KeyboardEvent) => {
      if (composingRef.current || event.isComposing || event.key === "Process") return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    bar.addEventListener("keydown", handleBarKeyDown);
    return () => bar.removeEventListener("keydown", handleBarKeyDown);
  }, []);

  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    onQueryChange(event.target.value);
  };
  const onCompositionStart = () => {
    composingRef.current = true;
    setComposing(true);
  };
  const onCompositionEnd = () => {
    composingRef.current = false;
    setComposing(false);
  };
  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing || event.key === "Process") return;
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (total === 0) return;
    if (event.shiftKey) {
      onPrev();
    } else {
      onNext();
    }
  };
  return { barRef, composing, onChange, onCompositionStart, onCompositionEnd, onInputKeyDown };
}

function useReplaceRowHandlers(
  canReplaceCurrent: boolean,
  onReplacementChange?: (value: string) => void,
  onReplaceCurrent?: () => void,
) {
  const onChange = (event: ChangeEvent<HTMLInputElement>) => {
    onReplacementChange?.(event.target.value);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (
      event.nativeEvent.isComposing ||
      event.key === "Process" ||
      Reflect.get(event.nativeEvent, "keyCode") === 229
    ) {
      return;
    }
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (canReplaceCurrent) onReplaceCurrent?.();
  };
  return { onChange, onKeyDown };
}

function ReplaceRow({
  replacement,
  canReplaceCurrent,
  canReplaceAll,
  replaceInputRef,
  onReplacementChange,
  onReplaceCurrent,
  onReplaceAll,
}: {
  replacement: string;
  canReplaceCurrent: boolean;
  canReplaceAll: boolean;
  replaceInputRef?: RefObject<HTMLInputElement | null>;
  onReplacementChange?: (value: string) => void;
  onReplaceCurrent?: () => void;
  onReplaceAll?: () => void;
}) {
  const { onChange, onKeyDown } = useReplaceRowHandlers(
    canReplaceCurrent,
    onReplacementChange,
    onReplaceCurrent,
  );
  return (
    <div className={styles.replaceRow} data-testid="document-replace-row">
      <div className={styles.field}>
        <Icon name="replace" size={14} />
        <input
          ref={replaceInputRef}
          type="text"
          className={styles.input}
          aria-label="置換後の文字列"
          placeholder="置換…"
          value={replacement}
          onChange={onChange}
          onKeyDown={onKeyDown}
        />
      </div>
      <div className={styles.controls}>
        <button
          type="button"
          className={styles.replaceButton}
          disabled={!canReplaceCurrent}
          onClick={onReplaceCurrent}
        >
          置換
        </button>
        <button
          type="button"
          className={styles.replaceButton}
          aria-label="すべて置換"
          disabled={!canReplaceAll}
          onClick={onReplaceAll}
        >
          すべて
        </button>
      </div>
    </div>
  );
}

function SearchControls({
  total,
  canReplace,
  replaceOpen,
  onToggleReplace,
  onPrev,
  onNext,
  onClose,
}: {
  total: number;
  canReplace: boolean;
  replaceOpen: boolean;
  onToggleReplace?: () => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  return (
    <div className={styles.controls}>
      {canReplace && onToggleReplace && (
        <IconButton
          name="replace"
          size="sm"
          label={replaceOpen ? "置換を閉じる" : "置換を開く"}
          active={replaceOpen}
          aria-expanded={replaceOpen}
          onClick={onToggleReplace}
        />
      )}
      <IconButton name="up" size="sm" label="前の一致へ" disabled={total === 0} onClick={onPrev} />
      <IconButton
        name="down"
        size="sm"
        label="次の一致へ"
        disabled={total === 0}
        onClick={onNext}
      />
      <IconButton name="close" size="sm" label="ページ内検索を閉じる" onClick={onClose} />
    </div>
  );
}

function SearchInputRow({
  props,
  input,
  count,
  noMatches,
}: {
  props: DocumentSearchBarProps;
  input: ReturnType<typeof useSearchBarInput>;
  count: string;
  noMatches: boolean;
}) {
  return (
    <div className={styles.searchRow}>
      <div className={styles.field}>
        <Icon name="search" size={14} />
        <input
          ref={props.inputRef}
          type="search"
          className={styles.input}
          aria-label="ページ内を検索"
          placeholder="ページ内を検索…"
          value={props.query}
          onChange={input.onChange}
          onCompositionStart={input.onCompositionStart}
          onCompositionEnd={input.onCompositionEnd}
          onKeyDown={input.onInputKeyDown}
        />
        {count && (
          <span
            className={`${styles.count} ${noMatches ? styles.countEmpty : ""}`}
            aria-hidden="true"
          >
            {count}
          </span>
        )}
      </div>
      <SearchControls
        total={props.total}
        canReplace={props.canReplace ?? false}
        replaceOpen={props.replaceOpen ?? false}
        onToggleReplace={props.onToggleReplace}
        onPrev={props.onPrev}
        onNext={props.onNext}
        onClose={props.onClose}
      />
    </div>
  );
}

export function DocumentSearchBar(props: DocumentSearchBarProps) {
  const input = useSearchBarInput(props);
  const count = formatCount(props.query, props.activeIndex, props.total);
  const announcement = formatAnnouncement({
    query: props.query,
    activeIndex: props.activeIndex,
    total: props.total,
    composing: input.composing,
    replaceNotice: props.replaceNotice ?? "",
  });
  const noMatches = props.query.length > 0 && props.total === 0;
  const showReplace = Boolean(props.canReplace && props.replaceOpen);

  return (
    <div className={styles.anchor}>
      <search
        ref={input.barRef}
        id="document-search-bar"
        aria-label="ページ内検索"
        className={styles.bar}
        data-testid="document-search"
        data-search-total={props.total}
        data-search-index={props.total > 0 ? props.activeIndex + 1 : 0}
      >
        <SearchInputRow props={props} input={input} count={count} noMatches={noMatches} />
        {showReplace && (
          <ReplaceRow
            replacement={props.replacement ?? ""}
            canReplaceCurrent={props.canReplaceCurrent ?? false}
            canReplaceAll={props.canReplaceAll ?? false}
            replaceInputRef={props.replaceInputRef}
            onReplacementChange={props.onReplacementChange}
            onReplaceCurrent={props.onReplaceCurrent}
            onReplaceAll={props.onReplaceAll}
          />
        )}
        <output className={styles.srOnly} aria-label="ページ内検索結果">
          {announcement}
        </output>
      </search>
    </div>
  );
}
