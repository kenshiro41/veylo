import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  type PageSearchMatch,
  splitTitleHighlights,
  type TitleSearchMatch,
} from "@/ui/editor/page-find";
import documentStyles from "@/ui/editor/document.module.css";

function normalizeTitleText(value: string): string {
  return value.replace(/[\r\n]+/g, " ");
}

function resizeTitleTextarea(el: HTMLTextAreaElement | null) {
  if (!el) return;
  el.style.height = "0px";
  const nextHeight = el.scrollHeight;
  if (nextHeight > 0) el.style.height = `${nextHeight}px`;
}

function useTitleAutoResize(inputRef: RefObject<HTMLTextAreaElement | null>, value: string) {
  useLayoutEffect(() => {
    if (value.length >= 0) resizeTitleTextarea(inputRef.current);
  }, [inputRef, value]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => resizeTitleTextarea(el));
    observer.observe(el);
    return () => observer.disconnect();
  }, [inputRef]);
}

function isCaretOnLastTitleLine(el: HTMLTextAreaElement): boolean {
  if (el.selectionStart !== el.selectionEnd) return false;
  if (el.selectionEnd === el.value.length) return true;
  const lineHeight = Number.parseFloat(getComputedStyle(el).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return false;
  return el.scrollHeight <= lineHeight * 1.6;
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
  onChange?: ComponentProps<"textarea">["onChange"],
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

  const handleChange: ComponentProps<"textarea">["onChange"] = (event) => {
    if (!onCommit) {
      onChange?.(event);
      return;
    }
    const next = normalizeTitleText(event.target.value);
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
  const commitNow = () => commitTitleDraft(refs, clearDraft);
  const value = onCommit && draft !== null ? draft : title;
  return {
    value,
    composingRef,
    handleChange,
    onCompositionStart,
    onCompositionEnd,
    onBlur,
    commitNow,
  };
}

function useTitleKeyDown(
  composingRef: RefObject<boolean>,
  commitNow: () => void,
  onFocusBody?: () => void,
) {
  return (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.key === "Process" ||
      Reflect.get(event.nativeEvent, "keyCode") === 229
    ) {
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter") {
      event.preventDefault();
      commitNow();
      onFocusBody?.();
      return;
    }
    if (event.key === "ArrowDown" && onFocusBody && isCaretOnLastTitleLine(event.currentTarget)) {
      event.preventDefault();
      commitNow();
      onFocusBody();
    }
  };
}

function useTitleScrollSync(backdropRef: RefObject<HTMLDivElement | null>) {
  const onScroll: ComponentProps<"textarea">["onScroll"] = (event) => {
    if (!backdropRef.current) return;
    backdropRef.current.scrollLeft = event.currentTarget.scrollLeft;
    backdropRef.current.scrollTop = event.currentTarget.scrollTop;
  };
  return onScroll;
}

export function PageTitleInput({
  title,
  readOnly,
  onChange,
  onCommit,
  onFocusBody,
  inputRef,
  matches,
  activeMatch,
}: {
  title: string;
  readOnly: boolean;
  onChange?: ComponentProps<"textarea">["onChange"];
  onCommit?: (value: string) => void;
  onFocusBody?: () => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  matches: readonly TitleSearchMatch[];
  activeMatch: PageSearchMatch | undefined;
}) {
  const backdropRef = useRef<HTMLDivElement>(null);
  const onScroll = useTitleScrollSync(backdropRef);
  const input = useTitleComposition(title, onCommit, onChange);
  const onKeyDown = useTitleKeyDown(input.composingRef, input.commitNow, onFocusBody);
  useTitleAutoResize(inputRef, input.value);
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
      <textarea
        ref={inputRef}
        rows={1}
        className={documentStyles.title}
        data-editor-title=""
        aria-label="ページタイトル"
        value={input.value}
        maxLength={300}
        placeholder="無題のページ"
        onChange={input.handleChange}
        onKeyDown={onKeyDown}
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
