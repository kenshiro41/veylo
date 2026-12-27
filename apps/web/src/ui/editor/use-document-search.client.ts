import { type RefObject, useEffect, useRef, useState } from "react";
import { resolvePageMentionDisplay } from "@/application/pages/page-links-model";
import { useVault } from "@/application/vault.client";
import {
  clampMatchIndex,
  findPageMatches,
  type PageSearchMatch,
  type ProseMirrorDocLike,
  stepMatchIndex,
  type TitleSearchMatch,
} from "@/ui/editor/page-find";
import {
  type BodyHighlightController,
  createBodyHighlightController,
  type EditorSearchTarget,
  hasOpenModalDialog,
  isPageFindShortcut,
  restoreSearchFocus,
  scrollToActiveMatch,
} from "@/ui/editor/page-find-dom.client";

type SearchState = {
  open: boolean;
  query: string;
  rawIndex: number;
  scrollTick: number;
  focusTick: number;
};

type DocumentSearchOptions = {
  title: string;
  titleInputRef: RefObject<HTMLInputElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
};

const initialState: SearchState = {
  open: false,
  query: "",
  rawIndex: 0,
  scrollTick: 0,
  focusTick: 0,
};

const emptyMatches: readonly PageSearchMatch[] = [];

function resolveVaultMentionTitle(pageId: string, fallbackTitle: string): string {
  const vaultState = useVault.getState();
  const items = vaultState.phase === "open" ? vaultState.items : [];
  return resolvePageMentionDisplay({ pageId, fallbackTitle }, items).title;
}

function usePageFindShortcut({
  open,
  returnFocusRef,
  onOpen,
}: {
  open: boolean;
  returnFocusRef: RefObject<HTMLElement | null>;
  onOpen: () => void;
}) {
  const openRef = useRef(open);
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    openRef.current = open;
    onOpenRef.current = onOpen;
  }, [open, onOpen]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isPageFindShortcut(event) || hasOpenModalDialog()) return;
      event.preventDefault();
      if (!openRef.current) {
        returnFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      onOpenRef.current();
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
}: {
  state: SearchState;
  doc: ProseMirrorDocLike | null;
  matches: readonly PageSearchMatch[];
  activeIndex: number;
  activeMatch: PageSearchMatch | undefined;
  searchTarget: EditorSearchTarget | null;
  highlightController: BodyHighlightController;
  titleInputRef: RefObject<HTMLInputElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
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
}

function useSearchDocumentVersion(open: boolean, searchTarget: EditorSearchTarget | null) {
  const [docVersion, setDocVersion] = useState(0);
  useEffect(() => {
    if (!open || !searchTarget) return;
    return searchTarget.subscribe(() => setDocVersion((value) => value + 1));
  }, [open, searchTarget]);
  return docVersion;
}

export function useDocumentSearch({ title, titleInputRef, triggerRef }: DocumentSearchOptions) {
  const [state, setState] = useState<SearchState>(initialState);
  const [searchTarget, setSearchTarget] = useState<EditorSearchTarget | null>(null);
  const [highlightController] = useState(createBodyHighlightController);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const docVersion = useSearchDocumentVersion(state.open, searchTarget);

  const active = state.open && state.query.length > 0;
  const doc = active && docVersion >= 0 ? (searchTarget?.getDoc() ?? null) : null;
  const matches = active
    ? findPageMatches(title, doc, state.query, resolveVaultMentionTitle)
    : emptyMatches;
  const activeIndex = clampMatchIndex(state.rawIndex, matches.length);
  const activeMatch: PageSearchMatch | undefined = matches.at(activeIndex);
  const titleMatches = matches.filter((match): match is TitleSearchMatch => match.kind === "title");

  useSearchEffects({
    state,
    doc,
    matches,
    activeIndex,
    activeMatch,
    searchTarget,
    highlightController,
    titleInputRef,
    inputRef,
  });

  const openAndFocus = () =>
    setState((current) => ({ ...current, open: true, focusTick: current.focusTick + 1 }));
  usePageFindShortcut({ open: state.open, returnFocusRef, onOpen: openAndFocus });

  const closeSearch = () => {
    setState(initialState);
    highlightController.clear();
    const target = returnFocusRef.current;
    returnFocusRef.current = null;
    restoreSearchFocus(target, triggerRef.current);
  };
  const toggleSearch = () => {
    if (state.open) {
      closeSearch();
      return;
    }
    returnFocusRef.current = triggerRef.current;
    openAndFocus();
  };
  const changeQuery = (query: string) =>
    setState((current) => ({ ...current, query, rawIndex: 0, scrollTick: current.scrollTick + 1 }));
  const step = (delta: 1 | -1) =>
    setState((current) => ({
      ...current,
      rawIndex: stepMatchIndex(
        clampMatchIndex(current.rawIndex, matches.length),
        matches.length,
        delta,
      ),
      scrollTick: current.scrollTick + 1,
    }));

  return {
    open: state.open,
    query: state.query,
    activeIndex,
    activeMatch,
    total: matches.length,
    titleMatches,
    inputRef,
    setSearchTarget,
    toggleSearch,
    closeSearch,
    changeQuery,
    nextMatch: () => step(1),
    prevMatch: () => step(-1),
  };
}
