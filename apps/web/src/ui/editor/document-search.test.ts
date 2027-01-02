import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { type ChangeEvent, createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import {
  afterEach,
  assert,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import {
  type EditorSearchTarget,
  SEARCH_ACTIVE_HIGHLIGHT,
  SEARCH_MATCH_HIGHLIGHT,
} from "@/ui/editor/page-find-dom.client";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";
import appCss from "@/styles.css?inline";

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

const titleInputRef: { current: HTMLTextAreaElement | null } = { current: null };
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
  const onTitleChange = (event: ChangeEvent<HTMLTextAreaElement>) => setTitle(event.target.value);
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

function requireElement<T extends Element>(
  container: ParentNode,
  selector: string,
  ctor: abstract new () => T,
): T {
  const element = container.querySelector(selector);
  expect(element instanceof ctor).toBe(true);
  if (!(element instanceof ctor)) throw new Error(`Expected element matching ${selector}`);
  return element;
}

function firstActiveBodyText(): string {
  const active = Array.from(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT) ?? []);
  const first = active.at(0);
  expect(first instanceof Range).toBe(true);
  if (!(first instanceof Range)) throw new Error("Expected active body Range");
  return first.toString();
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

    const titleInput = requireElement(uiHost, "[data-editor-title]", HTMLTextAreaElement);
    titleInput.focus();

    const ctrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true });
    window.dispatchEvent(ctrlF);
    await waitTick();
    expect(ctrlF.defaultPrevented).toBe(true);

    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    expect(document.activeElement).toBe(searchInput);

    await userEvent.fill(searchInput, "暗号化");
    await waitTick();

    const searchBar = requireElement(uiHost, '[data-testid="document-search"]', HTMLElement);
    expect(searchBar.getAttribute("data-search-total")).toBe("3");
    expect(searchBar.getAttribute("data-search-index")).toBe("1");
    expect(
      requireElement(uiHost, '[data-search-title-match="active"]', HTMLElement).textContent,
    ).toBe("暗号化");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(2);

    await userEvent.keyboard("{Enter}");
    await waitTick();
    expect(searchBar.getAttribute("data-search-index")).toBe("2");
    expect(firstActiveBodyText()).toBe("暗号化");

    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await waitTick();
    expect(searchBar.getAttribute("data-search-index")).toBe("1");
    expect(yUpdates).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await waitTick();
    expect(uiHost.querySelector('[data-testid="document-search"]')).toBeNull();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBeUndefined();
    expect(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT)).toBeUndefined();
    expect(document.activeElement).toBe(titleInput);
    expect(yUpdates).not.toHaveBeenCalled();
  });

  it("wraps long titles across multiple lines and keeps match highlights aligned while retaining search focus", async () => {
    uiHost.style.width = "220px";
    const longTitle = `${"あ".repeat(12)}目標${"い".repeat(35)}目標${"う".repeat(35)}目標`;
    const target = createTarget(editor, doc);
    flushSync(() => root.render(createElement(SearchHarness, { initialTitle: longTitle, target })));
    await waitTick();

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    const titleInput = requireElement(uiHost, "[data-editor-title]", HTMLTextAreaElement);
    expect(titleInput.scrollWidth).toBeLessThanOrEqual(titleInput.clientWidth + 2);
    expect(titleInput.getBoundingClientRect().height).toBeGreaterThan(60);

    await userEvent.fill(searchInput, "目標");
    await waitTick();
    expect(document.activeElement).toBe(searchInput);

    const backdrop = requireElement(uiHost, "[data-search-title-backdrop]", HTMLElement);
    const firstMark = requireElement(backdrop, '[data-search-title-match="active"]', HTMLElement);
    const firstTop = firstMark.getBoundingClientRect().top;

    await userEvent.keyboard("{Enter}");
    await waitTick();
    const secondMark = requireElement(backdrop, '[data-search-title-match="active"]', HTMLElement);
    const secondTop = secondMark.getBoundingClientRect().top;
    expect(secondTop).toBeGreaterThan(firstTop);

    await userEvent.keyboard("{Enter}");
    await waitTick();
    expect(document.activeElement).toBe(searchInput);

    const activeMark = requireElement(backdrop, '[data-search-title-match="active"]', HTMLElement);
    const inputRect = titleInput.getBoundingClientRect();
    const markRect = activeMark.getBoundingClientRect();
    expect(markRect.top).toBeGreaterThan(secondTop);
    expect(markRect.left).toBeGreaterThanOrEqual(inputRect.left - 2);
    expect(markRect.right).toBeLessThanOrEqual(inputRect.right + 2);
  });

  it("adds 10,000+ body match ranges iteratively without constructor spread RangeError and remains responsive", async () => {
    const blocks = Array.from({ length: 100 }, () => ({
      type: "paragraph" as const,
      content: "a ".repeat(100).trim(),
    }));
    editor.replaceBlocks(editor.document, blocks);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(createElement(SearchHarness, { initialTitle: "大量反復ページ", target })),
    );
    await waitTick();

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);

    const started = performance.now();
    await userEvent.fill(searchInput, "a");
    await waitTick();
    const searchElapsed = performance.now() - started;

    const searchBar = requireElement(uiHost, '[data-testid="document-search"]', HTMLElement);
    expect(searchBar.getAttribute("data-search-total")).toBe("10000");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(10000);
    expect(searchElapsed).toBeLessThan(3000);

    const navStarted = performance.now();
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await waitTick();
    const navElapsed = performance.now() - navStarted;
    expect(searchBar.getAttribute("data-search-index")).toBe("10000");
    expect(navElapsed).toBeLessThan(1000);
  });

  it("highlights all 1,050+ body matches including tail matches on manual scroll without an arbitrary cap", async () => {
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

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);

    await userEvent.fill(searchInput, "hit-");
    await waitTick();
    const searchBar = requireElement(uiHost, '[data-testid="document-search"]', HTMLElement);
    expect(searchBar.getAttribute("data-search-total")).toBe("1050");

    window.scrollTo(0, document.documentElement.scrollHeight);
    await waitTick();
    const matchRanges = highlightRanges(SEARCH_MATCH_HIGHLIGHT);
    expect(matchRanges).toHaveLength(1050);

    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await waitTick();
    expect(searchBar.getAttribute("data-search-index")).toBe("1050");
    const activeRange = highlightRanges(SEARCH_ACTIVE_HIGHLIGHT).at(0);
    expect(activeRange instanceof Range).toBe(true);
    assert(activeRange instanceof Range, "Expected active body Range");
    expect(hasMatchingRangeStart(matchRanges, activeRange)).toBe(true);
  });

  it("does not pull manual scroll back on unrelated parent re-renders or body updates", async () => {
    const blocks = Array.from({ length: 80 }, (_, index) => ({
      type: "paragraph" as const,
      content: dummySearchParagraphText(index),
    }));
    editor.replaceBlocks(editor.document, blocks);
    const target = createTarget(editor, doc);
    flushSync(() =>
      root.render(
        createElement(SearchHarness, { initialTitle: "スクロール保持", target, tick: 0 }),
      ),
    );
    await waitTick();

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);

    await userEvent.fill(searchInput, "一致ターゲット");
    await waitTick();

    window.scrollTo(0, 600);
    const scrolledY = window.scrollY;
    expect(scrolledY).toBeGreaterThan(200);

    flushSync(() =>
      root.render(
        createElement(SearchHarness, { initialTitle: "スクロール保持", target, tick: 1 }),
      ),
    );
    await waitTick();
    expect(window.scrollY).toBe(scrolledY);

    const lastBlock = editor.document.at(-1);
    expect(lastBlock).toBeDefined();
    assert(lastBlock, "Expected last block");
    editor.updateBlock(lastBlock, { content: "末尾の無関係な編集" });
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

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);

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

    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBe(initialHighlight);
    expect(
      requireElement(uiHost, '[data-testid="document-search"]', HTMLElement).getAttribute(
        "data-search-index",
      ),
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

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);

    await userEvent.fill(searchInput, "知識暗号");
    await waitTick();
    expect(
      requireElement(uiHost, '[data-testid="document-search"]', HTMLElement).getAttribute(
        "data-search-total",
      ),
    ).toBe("1");
    expect(firstActiveBodyText()).toBe("知識暗号");
  });

  it("ignores Enter and Escape during IME composition and announces only committed results", async () => {
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "日本語のテスト本文" }]);
    const target = createTarget(editor, doc);
    flushSync(() => root.render(createElement(SearchHarness, { initialTitle: "テスト", target })));
    await waitTick();

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await waitTick();
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    const status = requireElement(
      uiHost,
      'output[aria-label="ページ内検索結果"]',
      HTMLOutputElement,
    );

    searchInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    await userEvent.fill(searchInput, "存在しない語");
    await waitTick();
    expect(status.textContent).toBe("");

    searchInput.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await waitTick();
    expect(uiHost.querySelector('[data-testid="document-search"]')).not.toBeNull();

    searchInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await waitTick();
    expect(status.textContent).toBe("一致なし");
    expect(
      requireElement(uiHost, 'button[aria-label="次の一致へ"]', HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("updates matches live on remote Yjs sync in read-only mode and clears on empty query or unmount", async () => {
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
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    await userEvent.fill(searchInput, "同期更新");
    await waitTick();
    const searchBar = requireElement(uiHost, '[data-testid="document-search"]', HTMLElement);
    expect(searchBar.getAttribute("data-search-total")).toBe("0");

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

    expect(searchBar.getAttribute("data-search-total")).toBe("1");
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(1);

    await userEvent.clear(searchInput);
    await waitTick();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBeUndefined();
    expect(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT)).toBeUndefined();

    await userEvent.fill(searchInput, "同期更新");
    await waitTick();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)?.size).toBe(1);
    flushSync(() => root.render(null));
    await waitTick();
    expect(CSS.highlights.get(SEARCH_MATCH_HIGHLIGHT)).toBeUndefined();
    expect(CSS.highlights.get(SEARCH_ACTIVE_HIGHLIGHT)).toBeUndefined();
  });

  it("keeps field icons and controls sized and moves focus outline to the field container", async () => {
    const sheet = document.createElement("style");
    sheet.textContent = appCss;
    document.head.append(sheet);
    onTestFinished(() => sheet.remove());
    uiHost.style.width = "220px";
    flushSync(() =>
      root.render(
        createElement(DocumentSearchBar, {
          query: "暗号化",
          activeIndex: 0,
          total: 1,
          onQueryChange: () => {},
          onNext: () => {},
          onPrev: () => {},
          onClose: () => {},
          canReplace: true,
          replaceOpen: true,
          replacement: "復号",
          canReplaceCurrent: true,
          canReplaceAll: true,
          onToggleReplace: () => {},
          onReplacementChange: () => {},
          onReplaceCurrent: () => {},
          onReplaceAll: () => {},
        }),
      ),
    );
    await waitTick();

    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    const replaceInput = requireElement(
      uiHost,
      'input[aria-label="置換後の文字列"]',
      HTMLInputElement,
    );
    for (const input of [searchInput, replaceInput]) {
      const field = input.parentElement;
      assert(field instanceof HTMLElement, "Expected input field container");
      const icon = requireElement(field, "svg", SVGSVGElement);
      const rect = icon.getBoundingClientRect();
      expect(rect.width).toBeGreaterThanOrEqual(12);
      expect(rect.height).toBeGreaterThanOrEqual(12);

      input.focus();
      expect(document.activeElement).toBe(input);
      expect(field.matches(":focus-within")).toBe(true);
      expect(getComputedStyle(input).outlineStyle).toBe("none");
      expect(getComputedStyle(field).outlineStyle).toBe("solid");
    }

    const bar = requireElement(uiHost, '[data-testid="document-search"]', HTMLElement);
    const replaceRow = requireElement(uiHost, '[data-testid="document-replace-row"]', HTMLElement);
    const replaceButtons = Array.from(replaceRow.querySelectorAll("button"));
    const iconButtons = ["置換を閉じる", "前の一致へ", "次の一致へ", "ページ内検索を閉じる"].map(
      (label) => requireElement(bar, `button[aria-label="${label}"]`, HTMLButtonElement),
    );
    expect(replaceButtons).toHaveLength(2);
    expect(iconButtons).toHaveLength(4);
    const iconHeight = iconButtons[0].getBoundingClientRect().height;
    expect(iconHeight).toBeGreaterThanOrEqual(28);
    for (const button of [...replaceButtons, ...iconButtons]) {
      expect(button.getBoundingClientRect().height).toBeCloseTo(iconHeight, 0);
    }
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

  it("accounts for mobile editor dock when scrolling active body search match into view", async () => {
    editor.replaceBlocks(editor.document, [
      { type: "paragraph", content: "先頭段落" },
      { type: "paragraph", content: "下端ツールバー手前の一致語句" },
    ]);
    const dock = document.createElement("section");
    dock.dataset.testid = "compact-editor-dock";
    dock.getBoundingClientRect = () => new DOMRect(0, 140, 390, 44);
    document.body.append(dock);
    editorHost.style.marginTop = "220px";
    const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    try {
      const target = createTarget(editor, doc);
      flushSync(() =>
        root.render(createElement(SearchHarness, { initialTitle: "モバイル検索", target })),
      );
      await waitTick();
      const openBtn = requireElement(
        uiHost,
        'button[aria-label="ページ内を検索"]',
        HTMLButtonElement,
      );
      await userEvent.click(openBtn);
      const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
      await userEvent.fill(searchInput, "一致語句");
      await expect.poll(() => scrollSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      scrollSpy.mockRestore();
      editorHost.style.marginTop = "";
      dock.remove();
    }
  });
});

function highlightRanges(name: string) {
  return Array.from(CSS.highlights.get(name) ?? []);
}

function hasMatchingRangeStart(candidates: AbstractRange[], activeRange: Range) {
  return candidates.some(
    (candidate) =>
      candidate instanceof Range &&
      candidate.startContainer === activeRange.startContainer &&
      candidate.startOffset === activeRange.startOffset,
  );
}

function dummySearchParagraphText(index: number) {
  return index === 0 ? "先頭の一致ターゲット" : `ダミー行 ${index}`;
}
