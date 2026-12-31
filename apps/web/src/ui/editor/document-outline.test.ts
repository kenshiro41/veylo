import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { createElement, useEffect, useState } from "react";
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
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import {
  extractOutlineHeadings,
  type OutlineHeadingEntry,
  outlineEntriesEqual,
} from "@/ui/editor/document-outline";
import { type EditorOutlineTarget } from "@/ui/editor/document-outline-dom.client";
import { DocumentOutlinePanel } from "@/ui/editor/document-outline.client";
import { getEditorHistoryState } from "@/ui/editor/editor-block-actions.client";
import { useDocumentOutline } from "@/ui/editor/use-document-outline.client";
import tokensCss from "@/tokens.css?inline";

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

function createOutlineTarget(
  editor: ReturnType<typeof createTestEditor>,
  doc: Y.Doc,
): EditorOutlineTarget {
  let cached: OutlineHeadingEntry[] = [];
  return {
    getHeadings: () => {
      const next = extractOutlineHeadings(editor.document);
      if (!outlineEntriesEqual(cached, next)) cached = next;
      return cached;
    },
    subscribe: (listener) => {
      const unsubscribe = editor.onChange(listener, true);
      const onTransaction = () => queueMicrotask(listener);
      doc.on("afterTransaction", onTransaction);
      return () => {
        unsubscribe();
        doc.off("afterTransaction", onTransaction);
      };
    },
    getHeadingElement: (headingId) => {
      if (!editor.domElement) return null;
      return (
        Array.from(editor.domElement.querySelectorAll<HTMLElement>("[data-id]")).find(
          (el) => el.dataset.id === headingId,
        ) ?? null
      );
    },
  };
}

const triggerRef: { current: HTMLButtonElement | null } = { current: null };

function useOutlineHarnessModel(
  target: EditorOutlineTarget | null,
  floating: boolean,
  initialOpen: boolean,
) {
  const [open, setOpen] = useState(initialOpen);
  const { setOutlineTarget, ...outline } = useDocumentOutline({
    open,
    setOpen,
    triggerRef,
    floating,
  });

  useEffect(() => {
    setOutlineTarget(target);
    return () => setOutlineTarget(null);
  }, [setOutlineTarget, target]);

  return outline;
}

function OutlineHarness({
  target,
  floating = false,
  initialOpen = false,
}: {
  target: EditorOutlineTarget | null;
  floating?: boolean;
  initialOpen?: boolean;
}) {
  const outline = useOutlineHarnessModel(target, floating, initialOpen);

  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        ref: triggerRef,
        type: "button",
        "aria-label": "アウトライン",
        "aria-expanded": outline.open,
        onClick: outline.toggleOutline,
      },
      "アウトライン",
    ),
    outline.open
      ? createElement(DocumentOutlinePanel, {
          headings: outline.headings,
          activeId: outline.activeId,
          onSelect: outline.selectHeading,
          onClose: outline.closeOutline,
          floating,
          triggerRef,
        })
      : null,
  );
}

async function waitFrame() {
  await Promise.resolve();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function stubReducedMotion(matches: boolean) {
  const original = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => {
    const result = original(query);
    if (query === "(prefers-reduced-motion: reduce)") {
      Object.defineProperty(result, "matches", { value: matches, configurable: true });
    }
    return result;
  });
  return () => spy.mockRestore();
}

describe("document outline browser integration", () => {
  let stylesheet: HTMLStyleElement;
  let host: HTMLDivElement;
  let uiHost: HTMLDivElement;
  let editorHost: HTMLDivElement;
  let root: Root;
  let doc: Y.Doc;
  let editor: ReturnType<typeof createTestEditor>;

  beforeEach(() => {
    stylesheet = document.createElement("style");
    stylesheet.textContent = tokensCss;
    document.head.append(stylesheet);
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
    stylesheet.remove();
    doc.destroy();
    triggerRef.current = null;
    window.scrollTo(0, 0);
  });

  it("extracts H1-H3 live, ignores H4-H6, tracks edits/deletions/remote sync, and jumps without CRDT mutations", async () => {
    const restoreMotion = stubReducedMotion(false);
    const scrollSpy = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    onTestFinished(() => {
      restoreMotion();
      scrollSpy.mockRestore();
    });

    const specialId = 'heading-"special"[1]';
    editor.replaceBlocks(editor.document, [
      { id: "h-1", type: "heading", props: { level: 1 }, content: "はじめに" },
      { id: "h-2", type: "heading", props: { level: 2 }, content: "詳細設計" },
      { id: specialId, type: "heading", props: { level: 3 }, content: "暗号化境界" },
      { id: "h-4", type: "heading", props: { level: 4 }, content: "除外されるH4" },
    ]);

    const target = createOutlineTarget(editor, doc);
    flushSync(() => root.render(createElement(OutlineHarness, { target })));
    await waitFrame();

    const trigger = uiHost.querySelector<HTMLButtonElement>('button[aria-label="アウトライン"]');
    assert(trigger, "Expected outline toggle button");
    await userEvent.click(trigger);
    await waitFrame();

    const readItems = () =>
      Array.from(uiHost.querySelectorAll<HTMLButtonElement>("button[data-heading-id]")).map(
        (btn) => ({
          id: btn.dataset.headingId,
          text: btn.textContent,
          active: btn.getAttribute("aria-current"),
        }),
      );

    expect(readItems().map((item) => item.text)).toStrictEqual([
      "はじめに",
      "詳細設計",
      "暗号化境界",
    ]);

    // Live edit updates outline immediately.
    editor.updateBlock("h-2", { content: "詳細設計（更新）" });
    await waitFrame();
    expect(readItems().map((item) => item.text)).toStrictEqual([
      "はじめに",
      "詳細設計（更新）",
      "暗号化境界",
    ]);

    // Clicking a heading performs smooth scroll without mutating CRDT or Undo history.
    const yUpdates = vi.fn();
    doc.on("update", yUpdates);
    const historyBefore = getEditorHistoryState(editor);

    const specialButton = uiHost.querySelector<HTMLButtonElement>(
      'button[aria-label="暗号化境界（見出し3）"]',
    );
    assert(specialButton, "Expected special heading button");
    await userEvent.click(specialButton);
    await waitFrame();
    doc.off("update", yUpdates);

    expect(yUpdates).not.toHaveBeenCalled();
    expect(getEditorHistoryState(editor)).toStrictEqual(historyBefore);
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" }));
    expect(specialButton.getAttribute("aria-current")).toBe("location");

    // Remote Yjs update adds a heading in real time.
    const remoteDoc = new Y.Doc();
    const remoteHost = document.createElement("div");
    const remoteEditor = createTestEditor(remoteDoc);
    try {
      Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(doc));
      remoteEditor.mount(remoteHost);
      await waitFrame();
      remoteEditor.insertBlocks(
        [{ id: "h-remote", type: "heading", props: { level: 2 }, content: "リモート追記" }],
        specialId,
        "after",
      );
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(remoteDoc), "remote");
    } finally {
      remoteEditor.unmount();
      remoteDoc.destroy();
    }
    await waitFrame();
    expect(readItems().map((item) => item.text)).toStrictEqual([
      "はじめに",
      "詳細設計（更新）",
      "暗号化境界",
      "リモート追記",
    ]);

    // Deleting the active heading falls back cleanly without breaking active state.
    editor.removeBlocks([specialId]);
    await waitFrame();
    expect(readItems().map((item) => item.text)).toStrictEqual([
      "はじめに",
      "詳細設計（更新）",
      "リモート追記",
    ]);
    expect(uiHost.querySelector('button[aria-current="location"]')).not.toBeNull();
  });

  it("highlights the active heading as the document scrolls and uses instant scroll under reduced motion", async () => {
    const restoreMotion = stubReducedMotion(true);
    const topbar = document.createElement("header");
    topbar.dataset.testid = "topbar";
    topbar.style.position = "sticky";
    topbar.style.top = "0";
    topbar.style.height = "48px";
    topbar.getBoundingClientRect = () => new DOMRect(0, 0, 1200, 48);
    document.body.prepend(topbar);
    onTestFinished(() => {
      restoreMotion();
      topbar.remove();
    });

    const spacerParagraphs = Array.from({ length: 14 }, (_, idx) => ({
      type: "paragraph" as const,
      content: `ダミー段落 ${idx} `.repeat(12),
    }));
    editor.replaceBlocks(editor.document, [
      { id: "sec-1", type: "heading", props: { level: 1 }, content: "セクション1" },
      ...spacerParagraphs,
      { id: "sec-2", type: "heading", props: { level: 2 }, content: "セクション2" },
      ...spacerParagraphs,
      { id: "sec-3", type: "heading", props: { level: 2 }, content: "セクション3" },
      ...spacerParagraphs,
    ]);
    editor.isEditable = false;

    const target = createOutlineTarget(editor, doc);
    flushSync(() => root.render(createElement(OutlineHarness, { target, initialOpen: true })));
    await waitFrame();

    const sec1Btn = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="sec-1"]');
    const sec2Btn = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="sec-2"]');
    const sec3Btn = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="sec-3"]');
    assert(sec1Btn, "Expected section 1 button");
    assert(sec2Btn, "Expected section 2 button");
    assert(sec3Btn, "Expected section 3 button");
    expect(sec1Btn.getAttribute("aria-current")).toBe("location");

    // Scroll to section 2 manually and confirm scrollspy highlights sec-2.
    const sec2El = target.getHeadingElement("sec-2");
    assert(sec2El, "Expected sec-2 element");
    window.scrollTo({
      top: window.scrollY + sec2El.getBoundingClientRect().top - 40,
      behavior: "instant",
    });
    window.dispatchEvent(new Event("scroll"));
    await waitFrame();
    expect(sec2Btn.getAttribute("aria-current")).toBe("location");
    expect(sec1Btn.getAttribute("aria-current")).toBeNull();

    // Clicking sec-3 under reduced motion scrolls with instant behavior and clears sticky offset.
    const scrollSpy = vi.spyOn(window, "scrollTo");
    onTestFinished(() => scrollSpy.mockRestore());
    await userEvent.click(sec3Btn);
    await waitFrame();
    expect(scrollSpy).toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));
    expect(sec3Btn.getAttribute("aria-current")).toBe("location");
  });

  it("supports keyboard arrow navigation, Escape focus restoration, empty state, and floating auto-close", async () => {
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "見出しのない本文" }]);
    const target = createOutlineTarget(editor, doc);
    flushSync(() => root.render(createElement(OutlineHarness, { target, floating: true })));
    await waitFrame();

    const trigger = uiHost.querySelector<HTMLButtonElement>('button[aria-label="アウトライン"]');
    assert(trigger, "Expected trigger button");
    await userEvent.click(trigger);
    await waitFrame();

    expect(uiHost.textContent).toContain("見出し（H1〜H3）がありません");
    await userEvent.keyboard("{Escape}");
    await waitFrame();
    expect(uiHost.querySelector('[data-testid="document-outline"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Add headings, open floating outline, navigate via keyboard, and select to auto-close.
    editor.replaceBlocks(editor.document, [
      { id: "k-1", type: "heading", props: { level: 1 }, content: "項目A" },
      { id: "k-2", type: "heading", props: { level: 2 }, content: "項目B" },
      { id: "k-3", type: "heading", props: { level: 3 }, content: "項目C" },
    ]);
    await userEvent.click(trigger);
    await waitFrame();

    const k1 = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="k-1"]');
    const k2 = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="k-2"]');
    const k3 = uiHost.querySelector<HTMLButtonElement>('button[data-heading-id="k-3"]');
    assert(k1, "Expected k-1 outline button");
    assert(k2, "Expected k-2 outline button");
    assert(k3, "Expected k-3 outline button");
    expect(document.activeElement).toBe(k1);

    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(k2);
    await userEvent.keyboard("{End}");
    expect(document.activeElement).toBe(k3);
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(k1);

    await userEvent.click(k2);
    await waitFrame();
    expect(uiHost.querySelector('[data-testid="document-outline"]')).toBeNull();
  });
});
