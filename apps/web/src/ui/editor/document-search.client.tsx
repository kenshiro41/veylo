import {
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type PageSearchMatch,
  splitTitleHighlights,
  type TitleSearchMatch,
} from "@/ui/editor/page-find";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import styles from "@/ui/editor/document-search.module.css";
import documentStyles from "@/ui/editor/document.module.css";

export type DocumentSearchBarProps = {
  query: string;
  activeIndex: number;
  total: number;
  inputRef?: RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
};

function formatCount(query: string, activeIndex: number, total: number): string {
  if (query.length === 0) return "";
  if (total === 0) return "0 / 0";
  return `${activeIndex + 1} / ${total}`;
}

function formatAnnouncement(
  query: string,
  activeIndex: number,
  total: number,
  composing: boolean,
): string {
  if (composing || query.length === 0) return "";
  if (total === 0) return "一致なし";
  return `${total}件中 ${activeIndex + 1}件目`;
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

export function DocumentSearchBar({
  query,
  activeIndex,
  total,
  inputRef,
  onQueryChange,
  onNext,
  onPrev,
  onClose,
}: DocumentSearchBarProps) {
  const { barRef, composing, onChange, onCompositionStart, onCompositionEnd, onInputKeyDown } =
    useSearchBarInput({ total, onQueryChange, onNext, onPrev, onClose });
  const count = formatCount(query, activeIndex, total);
  const announcement = formatAnnouncement(query, activeIndex, total, composing);
  const noMatches = query.length > 0 && total === 0;

  return (
    <div className={styles.anchor}>
      <search
        ref={barRef}
        id="document-search-bar"
        aria-label="ページ内検索"
        className={styles.bar}
        data-testid="document-search"
        data-search-total={total}
        data-search-index={total > 0 ? activeIndex + 1 : 0}
      >
        <div className={styles.field}>
          <Icon name="search" size={14} />
          <input
            ref={inputRef}
            type="search"
            className={styles.input}
            aria-label="ページ内を検索"
            placeholder="ページ内を検索…"
            value={query}
            onChange={onChange}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onKeyDown={onInputKeyDown}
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
        <div className={styles.controls}>
          <IconButton
            name="up"
            size="sm"
            label="前の一致へ"
            disabled={total === 0}
            onClick={onPrev}
          />
          <IconButton
            name="down"
            size="sm"
            label="次の一致へ"
            disabled={total === 0}
            onClick={onNext}
          />
          <IconButton name="close" size="sm" label="ページ内検索を閉じる" onClick={onClose} />
        </div>
        <output className={styles.srOnly} aria-label="ページ内検索結果">
          {announcement}
        </output>
      </search>
    </div>
  );
}

function useTitleScrollSync(backdropRef: RefObject<HTMLDivElement | null>) {
  const onScroll: ComponentProps<"input">["onScroll"] = (event) => {
    if (backdropRef.current) backdropRef.current.scrollLeft = event.currentTarget.scrollLeft;
  };
  return onScroll;
}

type TitleCompositionRefs = {
  composingRef: RefObject<boolean>;
  draftRef: RefObject<string | null>;
  titleRef: RefObject<string>;
  onCommitRef: RefObject<((value: string) => void) | undefined>;
};

function commitTitleDraft(refs: TitleCompositionRefs, clearDraft?: () => void) {
  refs.composingRef.current = false;
  const commit = refs.onCommitRef.current;
  const next = refs.draftRef.current;
  if (!commit || next === null) return;
  refs.draftRef.current = null;
  clearDraft?.();
  if (next !== refs.titleRef.current) {
    refs.titleRef.current = next;
    commit(next);
  }
}

function useTitleComposition(
  title: string,
  onCommit?: (value: string) => void,
  onChange?: ComponentProps<"input">["onChange"],
) {
  const [draft, setDraft] = useState<string | null>(null);
  const composingRef = useRef(false);
  const draftRef = useRef<string | null>(null);
  const titleRef = useRef(title);
  const onCommitRef = useRef(onCommit);
  const refs: TitleCompositionRefs = { composingRef, draftRef, titleRef, onCommitRef };
  const clearDraft = () => setDraft(null);

  useEffect(() => {
    onCommitRef.current = onCommit;
  }, [onCommit]);

  useEffect(() => {
    if (draftRef.current === null) titleRef.current = title;
  }, [title]);

  useEffect(() => {
    const flushRefs: TitleCompositionRefs = { composingRef, draftRef, titleRef, onCommitRef };
    const flush = () => commitTitleDraft(flushRefs, () => setDraft(null));
    window.addEventListener("veylo:flush", flush);
    return () => {
      window.removeEventListener("veylo:flush", flush);
      commitTitleDraft(flushRefs);
    };
  }, []);

  const handleChange: ComponentProps<"input">["onChange"] = (event) => {
    if (!onCommit) {
      onChange?.(event);
      return;
    }
    const next = event.target.value;
    if (composingRef.current) {
      draftRef.current = next;
      setDraft(next);
      return;
    }
    draftRef.current = null;
    setDraft(null);
    if (next !== titleRef.current) {
      titleRef.current = next;
      onCommit(next);
    }
  };

  const onCompositionStart = () => {
    if (onCommit) composingRef.current = true;
  };
  const onCompositionEnd = () => {
    if (!onCommit) return;
    composingRef.current = false;
    queueMicrotask(() => commitTitleDraft(refs, clearDraft));
  };
  const onBlur = () => commitTitleDraft(refs, clearDraft);
  const value = onCommit && draft !== null ? draft : title;
  return { value, handleChange, onCompositionStart, onCompositionEnd, onBlur };
}

export function PageTitleInput({
  title,
  readOnly,
  onChange,
  onCommit,
  inputRef,
  matches,
  activeMatch,
}: {
  title: string;
  readOnly: boolean;
  onChange?: ComponentProps<"input">["onChange"];
  onCommit?: (value: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  matches: readonly TitleSearchMatch[];
  activeMatch: PageSearchMatch | undefined;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const onScroll = useTitleScrollSync(backdropRef);
  const input = useTitleComposition(title, onCommit, onChange);
  const segments = splitTitleHighlights(input.value, matches, activeMatch);
  return (
    <div className={documentStyles.titleWrap}>
      {segments.length > 0 && (
        <div
          ref={backdropRef}
          data-search-title-backdrop=""
          className={documentStyles.titleBackdrop}
          aria-hidden="true"
        >
          {segments.map((segment) =>
            segment.state === "plain" ? (
              segment.text
            ) : (
              <mark
                key={segment.key}
                data-search-title-match={segment.state}
                className={
                  segment.state === "active"
                    ? documentStyles.titleActive
                    : documentStyles.titleMatch
                }
              >
                {segment.text}
              </mark>
            ),
          )}
        </div>
      )}
      <input
        ref={inputRef}
        className={documentStyles.title}
        data-editor-title=""
        aria-label="ページタイトル"
        value={input.value}
        maxLength={300}
        placeholder="無題のページ"
        onChange={input.handleChange}
        onCompositionStart={input.onCompositionStart}
        onCompositionEnd={input.onCompositionEnd}
        onBlur={input.onBlur}
        onScroll={onScroll}
        readOnly={readOnly}
        inputMode={readOnly ? "none" : undefined}
      />
    </div>
  );
}
