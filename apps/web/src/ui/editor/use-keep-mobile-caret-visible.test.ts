import { BlockNoteEditor } from "@blocknote/core";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { assert, expect, it, onTestFinished } from "vite-plus/test";
import * as Y from "yjs";
import { EDITOR_TABLE_OPTIONS } from "@/application/pages/table-utils";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { useKeepMobileCaretVisible } from "@/ui/editor/use-keep-mobile-caret-visible.client";
import { isRecord } from "@veylo/shared";
import styles from "@/ui/editor/editor.module.css";

function selectEditorRange(editor: VeyloEditor, from: number, to: number) {
  const tiptap: unknown = Reflect.get(editor, "_tiptapEditor");
  if (!isRecord(tiptap) || !isRecord(tiptap.commands)) return;
  const setTextSelection = tiptap.commands.setTextSelection;
  if (typeof setTextSelection === "function") {
    Reflect.apply(setTextSelection, tiptap.commands, [{ from, to }]);
  }
}

function CaretVisibilityProbe() {
  useKeepMobileCaretVisible();
  return null;
}

function stubMobileViewportAndScroll() {
  const originalVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const originalScrollBy = window.scrollBy;
  const target = new EventTarget();
  let state = { offsetTop: 0, offsetLeft: 0, width: 390, height: 500, scale: 1 };
  const scrollDeltas: number[] = [];
  Object.defineProperties(target, {
    offsetTop: { get: () => state.offsetTop },
    offsetLeft: { get: () => state.offsetLeft },
    width: { get: () => state.width },
    height: { get: () => state.height },
    scale: { get: () => state.scale },
  });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: target });
  window.scrollBy = (arg?: ScrollToOptions | number, y?: number) => {
    const top = typeof arg === "number" ? (y ?? 0) : (arg?.top ?? 0);
    scrollDeltas.push(top);
  };
  onTestFinished(() => {
    window.scrollBy = originalScrollBy;
    if (originalVv) Object.defineProperty(window, "visualViewport", originalVv);
    else Reflect.deleteProperty(window, "visualViewport");
  });
  return {
    scrollDeltas,
    setViewport(next: Partial<typeof state>, eventType: "resize" | "scroll" = "resize") {
      state = { ...state, ...next };
      target.dispatchEvent(new Event(eventType));
    },
  };
}

function mountEditorHarness(paragraphs: string[]) {
  const doc = new Y.Doc();
  const editor: VeyloEditor = BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "テスト", color: "#2563eb" },
      },
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      dictionary: ja,
    }),
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  onTestFinished(() => {
    root.unmount();
    host.remove();
    doc.destroy();
  });
  flushSync(() => {
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(
          BlockNoteViewRaw<
            typeof editorSchema.blockSchema,
            typeof editorSchema.inlineContentSchema,
            typeof editorSchema.styleSchema
          >,
          {
            className: `veylo-editor ${styles.root}`,
            editor,
            theme: "light",
            sideMenu: false,
            formattingToolbar: false,
            slashMenu: false,
            linkToolbar: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
          },
          createElement(CaretVisibilityProbe),
        ),
      ),
    );
  });
  editor.replaceBlocks(
    editor.document,
    paragraphs.map((content) => ({ type: "paragraph", content })),
  );
  return { editor, host };
}

function appendOverlayElements() {
  const topbar = document.createElement("header");
  topbar.dataset.testid = "topbar";
  Object.assign(topbar.style, {
    position: "sticky",
    top: "0px",
    height: "48px",
    width: "390px",
  });
  topbar.getBoundingClientRect = () => new DOMRect(0, 0, 390, 48);

  const mobileToolbar = document.createElement("div");
  mobileToolbar.className = "bn-mobile-formatting-toolbar";
  Object.defineProperty(mobileToolbar, "offsetHeight", { configurable: true, value: 44 });

  const compactDock = document.createElement("section");
  compactDock.dataset.testid = "compact-editor-dock";
  compactDock.getBoundingClientRect = () => new DOMRect(0, 456, 390, 44);

  document.body.append(topbar, mobileToolbar, compactDock);
  onTestFinished(() => {
    topbar.remove();
    mobileToolbar.remove();
    compactDock.remove();
  });
  return { topbar, mobileToolbar, compactDock };
}

function waitAnimationFrame() {
  return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

it("scrolls minimally when caret is hidden behind mobile toolbars or sticky topbar and stays still inside visible band", async () => {
  const env = stubMobileViewportAndScroll();
  appendOverlayElements();
  const { editor } = mountEditorHarness(["先頭段落テキスト", "末尾段落テキスト"]);
  const pmView = editor.prosemirrorView;
  pmView.focus();
  let fakeCaret = { top: 470, bottom: 492 };
  const originalCoordsAtPos = pmView.coordsAtPos.bind(pmView);
  pmView.coordsAtPos = () => ({ left: 24, right: 26, ...fakeCaret });
  onTestFinished(() => {
    pmView.coordsAtPos = originalCoordsAtPos;
  });

  env.scrollDeltas.length = 0;
  // Visible band is [48, 456]; clearance = 10 -> safe [58, 446]. Caret bottom 492 -> +46px.
  env.setViewport({ height: 500 }, "resize");
  await expect.poll(() => env.scrollDeltas.at(-1)).toBe(46);

  // Already inside safe band [58, 446]: zero scroll.
  env.scrollDeltas.length = 0;
  fakeCaret = { top: 180, bottom: 204 };
  env.setViewport({ offsetTop: 0 }, "scroll");
  await waitAnimationFrame();
  expect(env.scrollDeltas).toStrictEqual([]);

  // Hidden above sticky topbar (caretTop 32 < safeTop 58): scrolls up by -26px.
  fakeCaret = { top: 32, bottom: 54 };
  env.setViewport({ height: 500 }, "resize");
  await expect.poll(() => env.scrollDeltas.at(-1)).toBe(-26);
});

it("tracks live DOM selection during IME composition and skips non-collapsed native range selection", async () => {
  const env = stubMobileViewportAndScroll();
  appendOverlayElements();
  const { editor, host } = mountEditorHarness(["日本語変換テスト段落"]);
  const pmView = editor.prosemirrorView;
  pmView.focus();

  // Select a range (non-empty selection) while NOT composing -> must not fight native selection handles.
  selectEditorRange(editor, 2, 6);
  const originalCoordsAtPos = pmView.coordsAtPos.bind(pmView);
  pmView.coordsAtPos = () => ({ left: 24, right: 26, top: 480, bottom: 502 });
  onTestFinished(() => {
    pmView.coordsAtPos = originalCoordsAtPos;
  });

  env.scrollDeltas.length = 0;
  env.setViewport({ height: 500 }, "resize");
  await waitAnimationFrame();
  expect(env.scrollDeltas).toStrictEqual([]);

  // Now simulate active IME composition (`composing = true`) with real DOM layout positioned behind the bottom toolbar.
  const editorDom = editor.domElement;
  assert(editorDom);
  host.style.marginTop = "470px";
  const textNode = editorDom.querySelector("p")?.firstChild;
  assert(textNode);
  const domSel = window.getSelection();
  const range = document.createRange();
  range.setStart(textNode, 0);
  range.setEnd(textNode, 3);
  domSel?.removeAllRanges();
  domSel?.addRange(range);
  Object.defineProperty(pmView, "composing", { configurable: true, value: true });
  onTestFinished(() => {
    Reflect.deleteProperty(pmView, "composing");
  });

  env.scrollDeltas.length = 0;
  editorDom.dispatchEvent(
    new CompositionEvent("compositionupdate", { bubbles: true, data: "日本" }),
  );
  await expect.poll(() => env.scrollDeltas.length).toBeGreaterThan(0);
  expect(env.scrollDeltas.at(-1)).toBeGreaterThan(20);

  // Collapsed live DOM selection during IME composition also resolves and scrolls minimally.
  const collapsedRange = document.createRange();
  collapsedRange.setStart(textNode, 2);
  collapsedRange.collapse(true);
  domSel?.removeAllRanges();
  domSel?.addRange(collapsedRange);
  env.scrollDeltas.length = 0;
  editorDom.dispatchEvent(
    new CompositionEvent("compositionupdate", { bubbles: true, data: "日本語" }),
  );
  await expect.poll(() => env.scrollDeltas.length).toBeGreaterThan(0);
  expect(env.scrollDeltas.at(-1)).toBeGreaterThan(20);
});

it("skips caret scrolling while a modal dialog is open or an external auxiliary input holds focus", async () => {
  const env = stubMobileViewportAndScroll();
  appendOverlayElements();
  const { editor } = mountEditorHarness(["モーダル抑制確認段落"]);
  const pmView = editor.prosemirrorView;
  pmView.focus();
  const originalCoordsAtPos = pmView.coordsAtPos.bind(pmView);
  pmView.coordsAtPos = () => ({ left: 24, right: 26, top: 485, bottom: 505 });
  onTestFinished(() => {
    pmView.coordsAtPos = originalCoordsAtPos;
  });

  // Open an aria-modal dialog -> caret scroll must skip.
  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  document.body.append(modal);
  onTestFinished(() => modal.remove());

  env.scrollDeltas.length = 0;
  env.setViewport({ height: 500 }, "resize");
  await waitAnimationFrame();
  expect(env.scrollDeltas).toStrictEqual([]);
  modal.remove();

  // Auxiliary input outside editor holds activeElement while editor.isFocused() is stubbed true -> skip.
  const auxInput = document.createElement("input");
  document.body.append(auxInput);
  onTestFinished(() => auxInput.remove());
  auxInput.focus();
  const originalIsFocused = editor.isFocused.bind(editor);
  editor.isFocused = () => true;
  onTestFinished(() => {
    editor.isFocused = originalIsFocused;
  });

  env.scrollDeltas.length = 0;
  env.setViewport({ height: 500 }, "resize");
  await waitAnimationFrame();
  expect(env.scrollDeltas).toStrictEqual([]);
});

function stubNullViewportAndScroll() {
  const originalVv = Object.getOwnPropertyDescriptor(window, "visualViewport");
  const originalScrollBy = window.scrollBy;
  const deltas: number[] = [];
  Object.defineProperty(window, "visualViewport", { configurable: true, value: null });
  window.scrollBy = (arg?: ScrollToOptions | number, y?: number) => {
    deltas.push(typeof arg === "number" ? (y ?? 0) : (arg?.top ?? 0));
  };
  onTestFinished(() => {
    window.scrollBy = originalScrollBy;
    if (originalVv) Object.defineProperty(window, "visualViewport", originalVv);
    else Reflect.deleteProperty(window, "visualViewport");
  });
  return deltas;
}

it("falls back to DOM selection bounds and clientHeight when coordsAtPos fails or visualViewport is absent", async () => {
  const deltas = stubNullViewportAndScroll();

  const dock = document.createElement("section");
  dock.dataset.testid = "compact-editor-dock";
  dock.getBoundingClientRect = () => new DOMRect(0, 120, 390, 44);
  document.body.append(dock);
  onTestFinished(() => dock.remove());

  const { editor, host } = mountEditorHarness(["フォールバック確認段落"]);
  host.style.marginTop = "200px";
  const pmView = editor.prosemirrorView;
  pmView.focus();
  const originalCoordsAtPos = pmView.coordsAtPos.bind(pmView);
  pmView.coordsAtPos = () => {
    throw new Error("stale layout");
  };
  onTestFinished(() => {
    pmView.coordsAtPos = originalCoordsAtPos;
  });

  const editorDom = editor.domElement;
  assert(editorDom);
  const textNode = editorDom.querySelector("p")?.firstChild;
  assert(textNode);
  const range = document.createRange();
  range.setStart(textNode, 1);
  range.collapse(true);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);

  deltas.length = 0;
  window.dispatchEvent(new Event("resize"));
  await expect.poll(() => deltas.length).toBeGreaterThan(0);
  expect(deltas.at(-1)).toBeGreaterThan(50);

  // Empty DOM selection or selection placed outside the editor DOM does not scroll even while editor reports focused.
  const originalIsFocused = editor.isFocused.bind(editor);
  editor.isFocused = () => true;
  onTestFinished(() => {
    editor.isFocused = originalIsFocused;
  });
  sel?.removeAllRanges();
  deltas.length = 0;
  window.dispatchEvent(new Event("resize"));
  await waitAnimationFrame();
  expect(deltas).toStrictEqual([]);

  const outsideText = document.createTextNode("外部ノード");
  document.body.append(outsideText);
  onTestFinished(() => outsideText.remove());
  const outsideRange = document.createRange();
  outsideRange.setStart(outsideText, 0);
  outsideRange.collapse(true);
  sel?.addRange(outsideRange);
  window.dispatchEvent(new Event("resize"));
  await waitAnimationFrame();
  expect(deltas).toStrictEqual([]);
});
