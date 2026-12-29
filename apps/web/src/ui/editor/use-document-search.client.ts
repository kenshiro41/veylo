import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { isMemberTarget, memberLabel } from "@/application/pages/member-mention.client";
import { resolvePageMentionDisplay } from "@/application/pages/page-links-model";
import { useVault } from "@/application/vault.client";
import {
  deriveSearchSnapshot,
  executeReplaceAll,
  executeReplaceCurrent,
} from "@/ui/editor/document-replace";
import {
  clampMatchIndex,
  type PageSearchMatch,
  type ProseMirrorDocLike,
  stepMatchIndex,
} from "@/ui/editor/page-find";
import {
  type BodyHighlightController,
  createBodyHighlightController,
  type EditorReplaceTarget,
  type EditorSearchTarget,
  hasOpenModalDialog,
  isPageFindShortcut,
  isPageReplaceShortcut,
  restoreSearchFocus,
  scrollToActiveMatch,
  type TitleControlElement,
} from "@/ui/editor/page-find-dom.client";

type SearchState = {
  open: boolean;
  replaceOpen: boolean;
  query: string;
  replacement: string;
  replaceNotice: string;
  rawIndex: number;
  scrollTick: number;
  focusTick: number;
  focusReplaceTick: number;
};

type DocumentSearchOptions = {
  title: string;
  readOnly?: boolean;
  onCommitTitle?: (title: string) => void;
  titleInputRef: RefObject<TitleControlElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
};

const initialState: SearchState = {
  open: false,
  replaceOpen: false,
  query: "",
  replacement: "",
  replaceNotice: "",
  rawIndex: 0,
  scrollTick: 0,
  focusTick: 0,
  focusReplaceTick: 0,
};

function resolveVaultMentionTitle(pageId: string, fallbackTitle: string): string {
  const vaultState = useVault.getState();
  if (isMemberTarget(pageId)) return memberLabel(vaultState, pageId);
  const items = vaultState.phase === "open" ? vaultState.items : [];
  return resolvePageMentionDisplay({ pageId, fallbackTitle }, items).title;
}

function usePageFindShortcut({
  open,
  readOnly,
  returnFocusRef,
  onOpenFind,
  onOpenReplace,
}: {
  open: boolean;
  readOnly: boolean;
  returnFocusRef: RefObject<HTMLElement | null>;
  onOpenFind: () => void;
  onOpenReplace: () => void;
}) {
  const openRef = useRef(open);
  const readOnlyRef = useRef(readOnly);
  const onOpenFindRef = useRef(onOpenFind);
  const onOpenReplaceRef = useRef(onOpenReplace);
  useEffect(() => {
    openRef.current = open;
    readOnlyRef.current = readOnly;
    onOpenFindRef.current = onOpenFind;
    onOpenReplaceRef.current = onOpenReplace;
  }, [open, readOnly, onOpenFind, onOpenReplace]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (hasOpenModalDialog()) return;
      if (isPageFindShortcut(event)) {
        event.preventDefault();
        if (!openRef.current) {
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        onOpenFindRef.current();
        return;
      }
      if (!readOnlyRef.current && isPageReplaceShortcut(event)) {
        event.preventDefault();
        if (!openRef.current) {
          returnFocusRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }
        onOpenReplaceRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [returnFocusRef]);
}

function useSearchEffects({
  state,
  doc,
  matches,
  activeIndex,
  activeMatch,
  searchTarget,
  highlightController,
  titleInputRef,
  inputRef,
  replaceInputRef,
}: {
  state: SearchState;
  doc: ProseMirrorDocLike | null;
  matches: readonly PageSearchMatch[];
  activeIndex: number;
  activeMatch: PageSearchMatch | undefined;
  searchTarget: EditorSearchTarget | null;
  highlightController: BodyHighlightController;
  titleInputRef: RefObject<TitleControlElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  replaceInputRef: RefObject<HTMLInputElement | null>;
}) {
  const lastScrolledTickRef = useRef(0);

  useEffect(() => {
    if (!state.open || state.query.length === 0 || matches.length === 0) {
      highlightController.clear();
      return;
    }
    highlightController.sync({
      target: searchTarget,
      doc,
      query: state.query,
      matches,
      activeIndex,
    });
  }, [state.open, state.query, doc, searchTarget, matches, activeIndex, highlightController]);

  useEffect(() => () => highlightController.clear(), [highlightController]);

  useEffect(() => {
    if (!state.open || state.scrollTick === 0) {
      lastScrolledTickRef.current = 0;
      return;
    }
    if (state.scrollTick === lastScrolledTickRef.current || !activeMatch) return;
    lastScrolledTickRef.current = state.scrollTick;
    scrollToActiveMatch({
      match: activeMatch,
      target: searchTarget,
      titleInput: titleInputRef.current,
    });
  }, [state.open, state.scrollTick, activeMatch, searchTarget, titleInputRef]);

  useEffect(() => {
    if (!state.open || state.focusTick === 0) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [state.open, state.focusTick, inputRef]);

  useEffect(() => {
    if (!state.open || !state.replaceOpen || state.focusReplaceTick === 0) return;
    const input = replaceInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [state.open, state.replaceOpen, state.focusReplaceTick, replaceInputRef]);
}

function useSearchDocumentVersion(open: boolean, searchTarget: EditorSearchTarget | null) {
  const [docVersion, setDocVersion] = useState(0);
  useEffect(() => {
    if (!open || !searchTarget) return;
    return searchTarget.subscribe(() => setDocVersion((value) => value + 1));
  }, [open, searchTarget]);
  return docVersion;
}

function useReplaceCallbacks({
  derived,
  title,
  replacement,
  onCommitTitle,
  replaceTarget,
  setState,
}: {
  derived: ReturnType<typeof deriveSearchSnapshot>;
  title: string;
  replacement: string;
  onCommitTitle?: (title: string) => void;
  replaceTarget: EditorReplaceTarget | null;
  setState: Dispatch<SetStateAction<SearchState>>;
}) {
  const toggleReplace = () => {
    if (!derived.canReplace) return;
    setState((c) => ({
      ...c,
      replaceOpen: !c.replaceOpen,
      focusReplaceTick: !c.replaceOpen ? c.focusReplaceTick + 1 : c.focusReplaceTick,
    }));
  };
  const changeReplacement = (value: string) =>
    setState((c) => ({ ...c, replacement: value, replaceNotice: "" }));
  const replaceCurrent = () => {
    if (!executeReplaceCurrent({ derived, title, replacement, onCommitTitle, replaceTarget })) {
      return;
    }
    setState((c) => ({ ...c, replaceNotice: "1件置換しました", scrollTick: c.scrollTick + 1 }));
  };
  const replaceAll = () => {
    const count = executeReplaceAll({ derived, title, replacement, onCommitTitle, replaceTarget });
    if (count === 0) return;
    setState((c) => ({
      ...c,
      replaceNotice: `${count}件置換しました`,
      rawIndex: 0,
      scrollTick: c.scrollTick + 1,
    }));
  };
  return { toggleReplace, changeReplacement, replaceCurrent, replaceAll };
}

function useSearchActions({
  open,
  matchCount,
  highlightController,
  returnFocusRef,
  triggerRef,
  setState,
}: {
  open: boolean;
  matchCount: number;
  highlightController: BodyHighlightController;
  returnFocusRef: RefObject<HTMLElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  setState: Dispatch<SetStateAction<SearchState>>;
}) {
  const openAndFocus = () =>
    setState((current) => ({ ...current, open: true, focusTick: current.focusTick + 1 }));
  const openReplaceAndFocus = () =>
    setState((current) => ({
      ...current,
      open: true,
      replaceOpen: true,
      focusTick: current.query.length === 0 ? current.focusTick + 1 : current.focusTick,
      focusReplaceTick:
        current.query.length > 0 ? current.focusReplaceTick + 1 : current.focusReplaceTick,
    }));
  const closeSearch = () => {
    setState(initialState);
    highlightController.clear();
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    restoreSearchFocus(target, triggerRef.current);
  };
  const toggleSearch = () => {
    if (open) {
      closeSearch();
      return;
    }
    returnFocusRef.current = triggerRef.current;
    openAndFocus();
  };
  const changeQuery = (query: string) =>
    setState((c) => ({
      ...c,
      query,
      replaceNotice: "",
      rawIndex: 0,
      scrollTick: c.scrollTick + 1,
    }));
  const step = (delta: 1 | -1) =>
    setState((c) => ({
      ...c,
      replaceNotice: "",
      rawIndex: stepMatchIndex(clampMatchIndex(c.rawIndex, matchCount), matchCount, delta),
      scrollTick: c.scrollTick + 1,
    }));
  return {
    openAndFocus,
    openReplaceAndFocus,
    closeSearch,
    toggleSearch,
    changeQuery,
    nextMatch: () => step(1),
    prevMatch: () => step(-1),
  };
}

export function useDocumentSearch(options: DocumentSearchOptions) {
  const { title, readOnly = false, onCommitTitle, titleInputRef, triggerRef } = options;
  const [state, setState] = useState<SearchState>(initialState);
  const [searchTarget, setSearchTarget] = useState<EditorSearchTarget | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<EditorReplaceTarget | null>(null);
  const [highlightController] = useState(createBodyHighlightController);
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const docVersion = useSearchDocumentVersion(state.open, searchTarget);
  const doc =
    state.open && state.query.length > 0 && docVersion >= 0
      ? (searchTarget?.getDoc() ?? null)
      : null;
  const derived = deriveSearchSnapshot({
    title,
    readOnly,
    onCommitTitle,
    open: state.open,
    replaceOpenFlag: state.replaceOpen,
    query: state.query,
    rawIndex: state.rawIndex,
    doc,
    replaceTarget,
    resolveMentionTitle: resolveVaultMentionTitle,
  });

  useSearchEffects({
    state: { ...state, replaceOpen: derived.replaceOpen },
    doc,
    matches: derived.matches,
    activeIndex: derived.activeIndex,
    activeMatch: derived.activeMatch,
    searchTarget,
    highlightController,
    titleInputRef,
    inputRef,
    replaceInputRef,
  });

  const nav = useSearchActions({
    open: state.open,
    matchCount: derived.matches.length,
    highlightController,
    returnFocusRef,
    triggerRef,
    setState,
  });
  const rep = useReplaceCallbacks({
    derived,
    title,
    replacement: state.replacement,
    onCommitTitle,
    replaceTarget,
    setState,
  });

  usePageFindShortcut({
    open: state.open,
    readOnly,
    returnFocusRef,
    onOpenFind: nav.openAndFocus,
    onOpenReplace: nav.openReplaceAndFocus,
  });

  return {
    ...derived,
    ...nav,
    ...rep,
    open: state.open,
    query: state.query,
    replacement: state.replacement,
    replaceNotice: state.replaceNotice,
    total: derived.matches.length,
    inputRef,
    replaceInputRef,
    setSearchTarget,
    setReplaceTarget,
  };
}
