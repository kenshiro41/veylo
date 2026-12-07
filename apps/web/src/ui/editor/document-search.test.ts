import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { type ChangeEvent, createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import {
  type EditorSearchTarget,
  MAX_HIGHLIGHT_RANGES,
  SEARCH_ACTIVE_HIGHLIGHT,
  SEARCH_MATCH_HIGHLIGHT,
} from "@/ui/editor/page-find-dom.client";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";

function createTestEditor(doc: Y.Doc) {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
    }),
  );
}

function createTarget(editor: ReturnType<typeof createTestEditor>, doc: Y.Doc): EditorSearchTarget {
  return {
    getDoc: () => editor.prosemirrorState.doc,
    domAtPos: (pos) => editor.prosemirrorView.domAtPos(pos),
    subscribe: (listener) => {
      const unsubscribe = editor.onChange(listener, true);
      const onTransaction = () => queueMicrotask(listener);
      doc.on("afterTransaction", onTransaction);
      return () => {
        unsubscribe();
        doc.off("afterTransaction", onTransaction);
      };
    },
  };
}

const titleInputRef: { current: HTMLInputElement | null } = { current: null };
const triggerRef: { current: HTMLButtonElement | null } = { current: null };

function useHarnessModel(initialTitle: string, target: EditorSearchTarget | null) {
  const [title, setTitle] = useState(initialTitle);
  const { setSearchTarget, ...search } = useDocumentSearch({
    title,
    titleInputRef,
    triggerRef,
  });
  useEffect(() => {
    setSearchTarget(target);
    return () => setSearchTarget(null);
  }, [setSearchTarget, target]);
  const onTitleChange = (event: ChangeEvent<HTMLInputElement>) => setTitle(event.target.value);
  return { title, onTitleChange, search };
}

function SearchHarness({
  initialTitle,
  target,
  readOnly = false,
  tick = 0,
}: {
  initialTitle: string;
  target: EditorSearchTarget | null;
  readOnly?: boolean;
  tick?: number;
}) {
  const { title, onTitleChange, search } = useHarnessModel(initialTitle, target);
  return createElement(
    "div",
    { "data-render-tick": tick },
    createElement(
      "button",
      {
        ref: triggerRef,
        type: "button",
        "aria-label": "ページ内を検索",
        onClick: search.toggleSearch,
      },
      "検索",
    ),
    search.open
      ? createElement(DocumentSearchBar, {
          query: search.query,
          activeIndex: search.activeIndex,
          total: search.total,
          inputRef: search.inputRef,
          onQueryChange: search.changeQuery,
          onNext: search.nextMatch,
          onPrev: search.prevMatch,
          onClose: search.closeSearch,
        })
      : null,
    createElement(PageTitleInput, {
      title,
      readOnly,
      onChange: onTitleChange,
      inputRef: titleInputRef,
      matches: search.titleMatches,
      activeMatch: search.activeMatch,
    }),
  );
}

async function waitTick() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 25));
}

function firstActiveBodyText(): string {
  const active = Array.from(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT) ?? []);
  const first = active.at(0);
  return first instanceof Range ? first.toString() : "";
}

describe("in-page search browser integration", () => {
  let host: HTMLDivElement;
  let editorHost: HTMLDivElement;
  let uiHost: HTMLDivElement;
  let root: Root;
  let doc: Y.Doc;
  let editor: ReturnType<typeof createTestEditor>;

  beforeEach(() => {
    host = document.createElement("div");
    uiHost = document.createElement("div");
    editorHost = document.createElement("div");
    host.append(uiHost, editorHost);
    document.body.append(host);
    root = createRoot(uiHost);
    doc = new Y.Doc();
    editor = createTestEditor(doc);
    editor.mount(editorHost);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    editor.unmount();
    host.remove();
    doc.destroy();
    titleInputRef.current = null;
    triggerRef.current = null;
    window.scrollTo(0, 0);
  });

  it("opens via Ctrl+F, highlights title & body without CRDT mutations, navigates, and restores focus on Escape", async () => {
    editor.replaceBlocks(editor.document, [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "ゼロ知識", styles: { bold: true } },
          { type: "text", text: "暗号化メモ", styles: {} },
        ],
      },
      {
        type: "paragraph",
        content: [{ type: "text", text: "2番目の暗号化ブロック", styles: {} }],
      },
    ]);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "暗号化ノート", target })),
    );
    await waitTick();

    const yUpdates = vi.fn();
    doc.on("update", yUpdates);

    const titleInput = uiHost.querySelector<HTMLInputElement>("[data-editor-title]");
    titleInput?.focus();

    const ctrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    window.dispatchEvent(ctrlF);
    await waitTick();
    expect(ctrlF.defaultPrevented).toBe(true);

    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    expect(document.activeElement).toBe(searchInput);
    if (!searchInput) return;

    await userEvent.fill(searchInput, "暗号化");
    await waitTick();

    const searchBar = uiHost.querySelector('[data-testid="document-search"]');
    expect(searchBar?.getAttribute("data-search-total")).toBe("3");
    expect(searchBar?.getAttribute("data-search-index")).toBe("1");
    expect(uiHost.querySelector('[data-search-title-match="active"]')?.textContent).toBe("暗号化");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(2);

    await userEvent.keyboard("{Enter}");
    await waitTick();
    expect(searchBar?.getAttribute("data-search-index")).toBe("2");
    expect(firstActiveBodyText()).toBe("暗号化");

    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await waitTick();
    expect(searchBar?.getAttribute("data-search-index")).toBe("1");
    expect(yUpdates).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await waitTick();
    expect(uiHost.querySelector('[data-testid="document-search"]')).toBeNull();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBeUndefined();
    expect(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT)).toBeUndefined();
    expect(document.activeElement).toBe(titleInput);
    expect(yUpdates).not.toHaveBeenCalled();
  });

  it("scrolls off-screen matches in a long title horizontally and keeps backdrop synced while retaining search focus", async () => {
    uiHost.style.width = "220px";
    const longTitle = `${"あ".repeat(12)}目標${"い".repeat(35)}目標${"う".repeat(35)}目標`;
    const target = createTarget(editor, doc);
    flushSync(() => root.render(createElement(SearchHarness, { initialTitle: longTitle, target })));
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    const titleInput = uiHost.querySelector<HTMLInputElement>("[data-editor-title]");
    if (!searchInput || !titleInput) return;
    expect(titleInput.scrollWidth).toBeGreaterThan(titleInput.clientWidth);

    await userEvent.fill(searchInput, "目標");
    await waitTick();
    expect(document.activeElement).toBe(searchInput);

    // Step to 2nd and 3rd off-screen title matches
    await userEvent.keyboard("{Enter}");
    await waitTick();
    const midScroll = titleInput.scrollLeft;
    const backdrop = uiHost.querySelector<HTMLElement>("[data-search-title-backdrop]");
    expect(midScroll).toBeGreaterThan(0);
    expect(backdrop?.scrollLeft).toBe(midScroll);

    await userEvent.keyboard("{Enter}");
    await waitTick();
    const endScroll = titleInput.scrollLeft;
    expect(endScroll).toBeGreaterThan(midScroll);
    expect(backdrop?.scrollLeft).toBe(endScroll);
    expect(document.activeElement).toBe(searchInput);

    const activeMark = backdrop?.querySelector<HTMLElement>('[data-search-title-match="active"]');
    const inputRect = titleInput.getBoundingClientRect();
    const markRect = activeMark?.getBoundingClientRect();
    expect(markRect).toBeDefined();
    if (markRect) {
      expect(markRect.left).toBeGreaterThanOrEqual(inputRect.left - 2);
      expect(markRect.right).toBeLessThanOrEqual(inputRect.right + 2);
    }
  });

  it("slides highlight window around active match when body matches exceed MAX_HIGHLIGHT_RANGES", async () => {
    const blocks = Array.from({ length: 105 }, (_, blockIndex) => ({
      type: "paragraph" as const,
      content: Array.from(
        { length: 10 },
        (_token, tokenIndex) => `hit-${blockIndex}-${tokenIndex}`,
      ).join(" "),
    }));
    editor.replaceBlocks(editor.document, blocks);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "大量一致ページ", target })),
    );
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    if (!searchInput) return;

    await userEvent.fill(searchInput, "hit-");
    await waitTick();
    const searchBar = uiHost.querySelector('[data-testid="document-search"]');
    expect(searchBar?.getAttribute("data-search-total")).toBe("1050");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(MAX_HIGHLIGHT_RANGES);

    // Wrap to match #1050 via Shift+Enter -> window must shift to include #1050 and its neighbors
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await waitTick();
    expect(searchBar?.getAttribute("data-search-index")).toBe("1050");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(MAX_HIGHLIGHT_RANGES);
    const activeRange = Array.from(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT) ?? []).at(0);
    const matchRanges = Array.from(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT) ?? []);
    expect(activeRange instanceof Range).toBe(true);
    if (activeRange instanceof Range) {
      const hasSameRange = matchRanges.some(
        (candidate) =>
          candidate instanceof Range &&
          candidate.startContainer === activeRange.startContainer &&
          candidate.startOffset === activeRange.startOffset,
      );
      expect(hasSameRange).toBe(true);
    }
  });

  it("does not pull manual scroll back on unrelated parent re-renders or body updates", async () => {
    const blocks = Array.from({ length: 80 }, (_, index) => ({
      type: "paragraph" as const,
      content: index === 0 ? "先頭の一致ターゲット" : `ダミー行 ${index}`,
    }));
    editor.replaceBlocks(editor.document, blocks);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(
        createElement(SearchHarness, { initialTitle: "スクロール保持", target, tick: 0 }),
      ),
    );
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    if (!searchInput) return;

    await userEvent.fill(searchInput, "一致ターゲット");
    await waitTick();

    window.scrollTo(0, 600);
    const scrolledY = window.scrollY;
    expect(scrolledY).toBeGreaterThan(200);

    // Unrelated parent re-render must not scroll back
    flushSync(() =>
      root.render(
        createElement(SearchHarness, { initialTitle: "スクロール保持", target, tick: 1 }),
      ),
    );
    await waitTick();
    expect(window.scrollY).toBe(scrolledY);

    // Unrelated body edit must not scroll back
    const lastBlock = editor.document.at(-1);
    if (lastBlock) {
      editor.updateBlock(lastBlock, { content: "末尾の無関係な編集" });
    }
    await waitTick();
    expect(window.scrollY).toBe(scrolledY);
  });

  it("reuses match highlight set and navigates quickly across a long BlockNote document", async () => {
    const blocks = Array.from({ length: 160 }, (_, index) => ({
      type: "paragraph" as const,
      content: `長文ブロック ${index}: 応答性検証キーワードを含むテキスト`,
    }));
    editor.replaceBlocks(editor.document, blocks);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "長文応答性", target })),
    );
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    if (!searchInput) return;

    const inputStarted = performance.now();
    await userEvent.fill(searchInput, "応答性検証キーワード");
    await waitTick();
    const inputElapsed = performance.now() - inputStarted;
    expect(inputElapsed).toBeLessThan(2000);

    const initialHighlight = CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT);
    expect(initialHighlight?.size).toBe(160);

    const navStarted = performance.now();
    for (let step = 0; step < 15; step++) {
      await userEvent.keyboard("{Enter}");
    }
    await waitTick();
    const navElapsed = performance.now() - navStarted;
    expect(navElapsed).toBeLessThan(2000);

    // Match highlight set must be reused without rebuilding on navigation within the window
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBe(initialHighlight);
    expect(
      uiHost.querySelector('[data-testid="document-search"]')?.getAttribute("data-search-index"),
    ).toBe("16");
  });

  it("highlights matches split across inline formatting boundaries", async () => {
    editor.replaceBlocks(editor.document, [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "ゼロ知識", styles: { bold: true } },
          { type: "text", text: "暗号化メモ", styles: { italic: true } },
        ],
      },
    ]);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "書式テスト", target })),
    );
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    if (!searchInput) return;

    await userEvent.fill(searchInput, "知識暗号");
    await waitTick();
    expect(
      uiHost.querySelector('[data-testid="document-search"]')?.getAttribute("data-search-total"),
    ).toBe("1");
    expect(firstActiveBodyText()).toBe("知識暗号");
  });

  it("ignores Enter and Escape during IME composition and announces only committed results", async () => {
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "日本語のテスト本文" }]);
    const target = createTarget(editor, doc);
    flushSync(() => root.render(createElement(SearchHarness, { initialTitle: "テスト", target })));
    await waitTick();

    uiHost.querySelector<HTMLButtonElement>('button[aria-label="ページ内を検索"]')?.click();
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    const status = uiHost.querySelector<HTMLOutputElement>('output[aria-label="ページ内検索結果"]');
    if (!searchInput) return;

    searchInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await userEvent.fill(searchInput, "存在しない語");
    await waitTick();
    expect(status?.textContent).toBe("");

    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await waitTick();
    expect(uiHost.querySelector('[data-testid="document-search"]')).not.toBeNull();

    searchInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await waitTick();
    expect(status?.textContent).toBe("一致なし");
    expect(
      uiHost.querySelector<HTMLButtonElement>('button[aria-label="次の一致へ"]')?.disabled,
    ).toBe(true);
  });

  it("updates matches live on remote Yjs sync in read-only mode and clears on unmount", async () => {
    editor.isEditable = false;
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "初期本文" }]);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(
        createElement(SearchHarness, { initialTitle: "閲覧専用ページ", target, readOnly: true }),
      ),
    );
    await waitTick();

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true }),
    );
    await waitTick();
    const searchInput = uiHost.querySelector<HTMLInputElement>('input[type="search"]');
    if (!searchInput) return;
    await userEvent.fill(searchInput, "同期更新");
    await waitTick();
    expect(
      uiHost.querySelector('[data-testid="document-search"]')?.getAttribute("data-search-total"),
    ).toBe("0");

    const remoteDoc = new Y.Doc();
    const remoteHost = document.createElement("div");
    const remoteEditor = createTestEditor(remoteDoc);
    try {
      Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(doc));
      remoteEditor.mount(remoteHost);
      await waitTick();
      remoteEditor.replaceBlocks(remoteEditor.document, [
        { type: "paragraph", content: "初期本文と同期更新テキスト" },
      ]);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remoteDoc), "remote");
    } finally {
      remoteEditor.unmount();
      remoteDoc.destroy();
    }
    await waitTick();

    expect(
      uiHost.querySelector('[data-testid="document-search"]')?.getAttribute("data-search-total"),
    ).toBe("1");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(1);

    flushSync(() => root.render(null));
    await waitTick();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBeUndefined();
    expect(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT)).toBeUndefined();
  });

  it("does not intercept Ctrl/Cmd+F when a modal dialog is open", async () => {
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "ダイアログ競合テスト", target })),
    );
    await waitTick();

    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
    try {
      const ctrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
      window.dispatchEvent(ctrlF);
      await waitTick();
      expect(ctrlF.defaultPrevented).toBe(false);
      expect(uiHost.querySelector('[data-testid="document-search"]')).toBeNull();
    } finally {
      modal.remove();
    }
  });
});
