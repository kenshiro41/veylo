import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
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
import * as Y from "yjs";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { inferCalloutVariantFromText } from "@/application/pages/editor-block-models";
import { parseCalloutElement } from "@/application/pages/editor-callout-parse.client";
import { editorSchema } from "@/application/pages/editor-schema.client";
import {
  duplicateEditorBlock,
  getBlockActionCapabilities,
  getEditorHistoryState,
  setCalloutVariant,
} from "@/ui/editor/editor-block-actions.client";
import { PagePreview } from "@/ui/page-preview.client";
import { createItem } from "@veylo/core";

let container: HTMLDivElement;
let root: Root | undefined;
let activeEditor: typeof editorSchema.BlockNoteEditor | undefined;
let activeDoc: Y.Doc | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) {
    flushSync(() => root?.unmount());
    root = undefined;
  }
  activeEditor?.unmount();
  activeEditor = undefined;
  activeDoc?.destroy();
  activeDoc = undefined;
  container.remove();
});

function mountEditor(blocks: Array<Record<string, unknown>>, editable = true) {
  const doc = new Y.Doc();
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: editorSchema,
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "tester", color: "#2563eb" },
      },
    }),
  );
  editor.mount(container);
  editor.isEditable = editable;
  editor.replaceBlocks(editor.document, blocks);
  activeEditor = editor;
  activeDoc = doc;
  return { editor, doc };
}

describe("callout and tableOfContents blocks", () => {
  it("cycles callout variants with non-color labels, supports duplication, and locks in readOnly", async () => {
    const { editor } = mountEditor([
      {
        id: "callout-1",
        type: "callout",
        props: { variant: "info" },
        content: "補足メモ",
      },
    ]);

    const aside = container.querySelector('aside[data-callout-variant="info"]');
    expect(aside?.getAttribute("role")).toBe("note");
    expect(aside?.textContent).toContain("情報");

    const toggle = container.querySelector<HTMLButtonElement>(".bn-callout-variant-button");
    expect(toggle).not.toBeNull();
    toggle?.click();

    expect(container.querySelector('aside[data-callout-variant="tip"]')?.textContent).toContain(
      "ヒント",
    );
    expect(getBlockActionCapabilities(editor, "callout-1").isCallout).toBe(true);

    setCalloutVariant(editor, "callout-1", "danger");
    expect(container.querySelector('aside[data-callout-variant="danger"]')?.textContent).toContain(
      "警告",
    );

    duplicateEditorBlock(editor, "callout-1");
    expect(editor.document.filter((block) => block.type === "callout")).toHaveLength(2);

    const blocks = editor.document;
    const external = editor.blocksToHTMLLossy([blocks[0]]);
    expect(external).toContain('data-callout-variant="danger"');
    expect(external).toContain('data-callout-label="true"');
    const firstRound = editor.tryParseHTMLToBlocks(external);
    expect(firstRound[0]).toMatchObject({
      type: "callout",
      props: { variant: "danger" },
      content: [{ type: "text", text: "補足メモ" }],
    });
    const secondRound = editor.tryParseHTMLToBlocks(editor.blocksToHTMLLossy(firstRound));
    expect(secondRound[0]).toMatchObject({
      type: "callout",
      props: { variant: "danger" },
      content: [{ type: "text", text: "補足メモ" }],
    });

    const markdown = editor.blocksToMarkdownLossy([blocks[0]]);
    expect(markdown).toContain("\\[警告\\]");
    const parsedMarkdown = editor.tryParseMarkdownToBlocks(markdown);
    expect(parsedMarkdown[0]).toMatchObject({
      type: "quote",
      content: [
        { type: "text", text: "[警告]" },
        { type: "text", text: " 補足メモ" },
      ],
    });
    const reimported = await prepareNotionImport(
      new File([markdown], "roundtrip.md", { type: "text/markdown" }),
    );
    expect(reimported.pages[0]?.blocks).toMatchObject([
      {
        type: "callout",
        props: { variant: "danger" },
        content: [{ type: "text", text: "補足メモ" }],
      },
    ]);
    expect(inferCalloutVariantFromText("[情報] a")).toStrictEqual({
      variant: "info",
      stripped: "a",
    });
    expect(inferCalloutVariantFromText("[ヒント] b")).toStrictEqual({
      variant: "tip",
      stripped: "b",
    });
    expect(inferCalloutVariantFromText("[注意] c")).toStrictEqual({
      variant: "warning",
      stripped: "c",
    });
    expect(inferCalloutVariantFromText("[警告] d")).toStrictEqual({
      variant: "danger",
      stripped: "d",
    });

    editor.isEditable = false;
    await Promise.resolve();
    const lockedBtn = container.querySelector<HTMLButtonElement>(".bn-callout-variant-button");
    expect(lockedBtn?.disabled).toBe(true);
    expect(lockedBtn?.getAttribute("tabindex")).toBe("-1");
    lockedBtn?.click();
    expect(editor.getBlock(blocks[0].id)?.props).toMatchObject({ variant: "danger" });
  });

  it("falls back safely to info when rendering a callout with an unknown legacy variant", () => {
    mountEditor([
      {
        id: "callout-legacy",
        type: "callout",
        props: { variant: "legacy" },
        content: "互換フォールバック",
      },
    ]);

    const aside = container.querySelector('aside[data-callout-variant="info"]');
    expect(aside?.textContent).toContain("情報");
    expect(aside?.textContent).toContain("互換フォールバック");
  });

  it("tracks heading edits, duplicates, nesting, and deletions in TOC without mutating CRDT or history", async () => {
    const { editor, doc } = mountEditor([
      { id: "toc-1", type: "tableOfContents" },
      { id: "h-1", type: "heading", props: { level: 2 }, content: "概要" },
      {
        id: "toggle-1",
        type: "toggleListItem",
        content: "詳細",
        children: [{ id: "h-2", type: "heading", props: { level: 3 }, content: "手順" }],
      },
      { id: "h-3", type: "heading", props: { level: 2 }, content: "概要" },
    ]);

    const readToc = () =>
      Array.from(container.querySelectorAll<HTMLButtonElement>(".bn-toc-link")).map((btn) => ({
        text: btn.textContent,
        label: btn.getAttribute("aria-label"),
        depth: btn.parentElement?.getAttribute("data-toc-depth"),
      }));

    expect(readToc()).toStrictEqual([
      { text: "概要", label: "概要（見出し2）", depth: "0" },
      { text: "手順", label: "手順（見出し3）", depth: "1" },
      { text: "概要", label: "概要（見出し2・2）", depth: "0" },
    ]);

    editor.updateBlock("h-1", { content: "はじめに" });
    await Promise.resolve();
    expect(readToc()[0]?.text).toBe("はじめに");

    const updatesBeforeJump = 0;
    let yUpdates = updatesBeforeJump;
    const onUpdate = () => {
      yUpdates++;
    };
    doc.on("update", onUpdate);
    const historyBefore = getEditorHistoryState(editor);

    container.querySelectorAll<HTMLButtonElement>(".bn-toc-link")[1]?.click();
    await Promise.resolve();
    doc.off("update", onUpdate);

    expect(yUpdates).toBe(0);
    expect(getEditorHistoryState(editor)).toStrictEqual(historyBefore);
    expect(editor.getTextCursorPosition().block.id).toBe("h-2");

    editor.removeBlocks(["h-3"]);
    await Promise.resolve();
    expect(readToc().map((item) => item.text)).toStrictEqual(["はじめに", "手順"]);

    const markdown = editor.blocksToMarkdownLossy(editor.document);
    expect(markdown).toContain("はじめに");

    expect(getBlockActionCapabilities(editor, "toc-1").canTurnInto).toBe(false);
  });

  it("renders callout and derived TOC in read-only PagePreview", () => {
    const item = {
      ...createItem(),
      blocks: [
        { id: "toc-p", type: "tableOfContents", props: {} },
        { id: "c-p", type: "callout", props: { variant: "tip" }, content: "便利なコツ" },
        { id: "h-p", type: "heading", props: { level: 2 }, content: "プレビュー見出し" },
      ],
    };
    root = createRoot(container);
    flushSync(() => root?.render(createElement(PagePreview, { item })));

    expect(container.querySelector('aside[data-callout-variant="tip"]')?.textContent).toContain(
      "ヒント",
    );
    expect(container.querySelector(".bn-callout-body")?.textContent).toBe("便利なコツ");
    expect(container.querySelector(".bn-toc-list")?.textContent).toContain("プレビュー見出し");
  });

  it("jumps to headings whose IDs contain selector metacharacters without throwing", async () => {
    const specialId = 'heading-"a"[0]';
    const { editor } = mountEditor([
      { id: "toc-special", type: "tableOfContents" },
      { id: specialId, type: "heading", props: { level: 2 }, content: "特殊ID見出し" },
    ]);

    const link = container.querySelector<HTMLButtonElement>(".bn-toc-link");
    expect(link?.textContent).toBe("特殊ID見出し");
    link?.click();
    await Promise.resolve();
    expect(editor.getTextCursorPosition().block.id).toBe(specialId);
  });

  it("handles read-only TOC scroll with reduced motion, empty TOC state, and HTML callout parsing", async () => {
    const { scrollCalls, restore } = stubReducedMotionAndScroll();
    onTestFinished(restore);
    const { editor } = mountEditor([{ id: "toc-empty", type: "tableOfContents" }], true);
    expect(container.querySelector<HTMLOListElement>(".bn-toc-list")?.hidden).toBe(true);
    expect(container.querySelector<HTMLParagraphElement>(".bn-toc-empty")?.hidden).toBe(false);

    editor.replaceBlocks(editor.document, [
      { id: "toc-ro", type: "tableOfContents" },
      { id: "c-ro", type: "callout", props: { variant: "info" }, content: "メモ" },
      { id: "h-ro", type: "heading", props: { level: 2 }, content: "閲覧見出し" },
    ]);
    const calloutBtn = container.querySelector<HTMLButtonElement>(".bn-callout-variant-button");
    const mouseDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    calloutBtn?.dispatchEvent(mouseDown);
    expect(mouseDown.defaultPrevented).toBe(true);

    editor.isEditable = false;
    await Promise.resolve();
    const focusSpy = vi.spyOn(editor, "focus");
    const tocLink = container.querySelector<HTMLButtonElement>(".bn-toc-link");
    tocLink?.click();
    await Promise.resolve();
    expect(scrollCalls).toContainEqual({ behavior: "instant", block: "start" });
    expect(focusSpy).not.toHaveBeenCalled();
    const headingEl = container.querySelector<HTMLElement>('[data-id="h-ro"]');
    expect(headingEl?.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(headingEl);

    // Re-enabling edit mode removes tabindex=-1 and allows cycling again.
    editor.isEditable = true;
    await Promise.resolve();
    expect(calloutBtn?.getAttribute("tabindex")).toBeNull();

    // Clicking a stale TOC button after the target heading is removed does not throw.
    const staleLink = container.querySelector<HTMLButtonElement>(".bn-toc-link");
    assert(staleLink, "Missing TOC link button");
    editor.removeBlocks(["h-ro"]);
    expect(() => staleLink.click()).not.toThrow();

    // Parse HTML callouts from explicit data-callout-variant and alert aside prefix (stripped).
    const parsedExplicit = editor.tryParseHTMLToBlocks(
      '<aside data-callout-variant="warning"><p>注意点</p></aside>',
    );
    expect(parsedExplicit[0]).toMatchObject({ type: "callout", props: { variant: "warning" } });
    const parsedQuoteAlert = editor.tryParseHTMLToBlocks("<aside>[!TIP] コツ</aside>");
    expect(parsedQuoteAlert[0]).toMatchObject({
      type: "callout",
      props: { variant: "tip" },
      content: [{ type: "text", text: "コツ" }],
    });
    const parsedWrappedAlert = editor.tryParseHTMLToBlocks(
      "<aside><p><strong>[!WARNING]</strong> 気をつけて</p></aside>",
    );
    expect(parsedWrappedAlert[0]).toMatchObject({
      type: "callout",
      props: { variant: "warning" },
      content: [{ type: "text", text: "気をつけて" }],
    });
    const parsedPlainAside = editor.tryParseHTMLToBlocks("<aside>通常の補足</aside>");
    expect(parsedPlainAside[0]?.type).not.toBe("callout");
    const plainAside = document.createElement("aside");
    plainAside.innerHTML = '<span data-callout-label="true">残るラベル</span>通常の補足';
    expect(parseCalloutElement(plainAside)).toBeUndefined();
    expect(plainAside.querySelector("[data-callout-label]")?.textContent).toBe("残るラベル");
    const parsedPlainAsideWithLabel = editor.tryParseHTMLToBlocks(
      '<aside><span data-callout-label="true">残るラベル</span>通常の補足</aside>',
    );
    expect(parsedPlainAsideWithLabel[0]?.type).not.toBe("callout");
    expect(parsedPlainAsideWithLabel[0]).toMatchObject({
      content: [{ type: "text", text: "残るラベル通常の補足" }],
    });
    const parsedPlainQuote = editor.tryParseHTMLToBlocks("<blockquote>通常の引用</blockquote>");
    expect(parsedPlainQuote[0]?.type).toBe("quote");

    // Nested data-callout-label deeper than direct child / <p> child is preserved.
    const parsedNestedLabel = editor.tryParseHTMLToBlocks(
      '<blockquote data-callout-variant="info"><p><strong data-callout-label="true">[情報] </strong><span><span data-callout-label="true">残す</span>本文</span></p></blockquote>',
    );
    expect(parsedNestedLabel[0]).toMatchObject({
      type: "callout",
      props: { variant: "info" },
      content: [{ type: "text", text: "残す本文" }],
    });
  });
});

function stubReducedMotionAndScroll() {
  const scrollCalls: ScrollIntoViewOptions[] = [];
  const scrollSpy = vi
    .spyOn(Element.prototype, "scrollIntoView")
    .mockImplementation((arg?: boolean | ScrollIntoViewOptions) => {
      if (arg && typeof arg === "object") scrollCalls.push(arg);
    });
  const originalMatchMedia = window.matchMedia.bind(window);
  const matchMediaSpy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const result = originalMatchMedia(query);
    if (query === "(prefers-reduced-motion: reduce)") {
      Object.defineProperty(result, "matches", { value: true, configurable: true });
    }
    return result;
  });
  return {
    scrollCalls,
    restore: () => {
      scrollSpy.mockRestore();
      matchMediaSpy.mockRestore();
    },
  };
}
