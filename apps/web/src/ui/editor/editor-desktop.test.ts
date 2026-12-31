import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { createElement, useEffect, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  getSelectedTopLevelBlocks,
} from "@/ui/editor/editor-block-actions.client";
import {
  type EditorBodyHandle,
  useEditorBodyHandle,
  useEditorReplaceTarget,
} from "@/ui/editor/editor-desktop-hooks.client";
import {
  desktopEditingExtension,
  keepColorsOnEnter,
  restoreYUndoOnRemount,
} from "@/ui/editor/editor-extensions.client";
import { sanitizePastedHtml } from "@/ui/editor/editor-paste";
import { createEditorPositionMemory } from "@/ui/editor/editor-position-memory.client";
import {
  handleEditorPaste,
  tableEnhancementsExtension,
} from "@/ui/editor/editor-table-extension.client";
import {
  type EditorReplaceTarget,
  type EditorSearchTarget,
  isPageReplaceShortcut,
} from "@/ui/editor/page-find-dom.client";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";

function createTestEditor(target: Y.Doc) {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: target.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      extensions: [
        keepColorsOnEnter,
        restoreYUndoOnRemount,
        desktopEditingExtension,
        tableEnhancementsExtension,
      ],
      pasteHandler: handleEditorPaste,
    }),
  );
}

type TestEditor = ReturnType<typeof createTestEditor>;

function blockTexts(editor: TestEditor): string[] {
  return editor.document.map((block) =>
    Array.isArray(block.content)
      ? block.content
          .map((part) => {
            if ("text" in part) return part.text;
            if (part.type === "link" && Array.isArray(part.content)) {
              return part.content.map((child) => ("text" in child ? child.text : "")).join("");
            }
            return "";
          })
          .join("")
      : "",
  );
}

function inlineTextParts(editor: TestEditor, blockIndex: number) {
  const content = editor.document[blockIndex]?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((part) => part.type === "text");
}

function dispatchPaste(editor: TestEditor, entries: Record<string, string>) {
  const data = new DataTransfer();
  for (const [type, value] of Object.entries(entries)) {
    data.setData(type, value);
  }
  const event = new ClipboardEvent("paste", {
    clipboardData: data,
    bubbles: true,
    cancelable: true,
  });
  editor.prosemirrorView.dom.dispatchEvent(event);
  return event;
}

function requireElement<T extends Element>(
  container: ParentNode,
  selector: string,
  ctor: abstract new () => T,
): T {
  const found = container.querySelector(selector);
  assert(found instanceof ctor, `Expected ${selector} to match ${ctor.name}`);
  return found;
}

function createSearchAndReplaceTargets(editor: TestEditor): {
  searchTarget: EditorSearchTarget;
  replaceTarget: EditorReplaceTarget;
} {
  return {
    searchTarget: {
      getDoc: () => editor.prosemirrorState.doc,
      domAtPos: (pos) => editor.prosemirrorView.domAtPos(pos),
      subscribe: (listener) => editor.onChange(listener, true),
    },
    replaceTarget: {
      replaceRange: (from, to, replacement) => {
        editor.transact((tr) => {
          tr.insertText(replacement, from, to);
        });
        return true;
      },
      replaceAllRanges: (ranges, replacement) => {
        const sorted = ranges.toSorted((a, b) => b.from - a.from);
        editor.transact((tr) => {
          for (const range of sorted) tr.insertText(replacement, range.from, range.to);
        });
        return sorted.length;
      },
    },
  };
}

const harnessTitleRef: { current: HTMLTextAreaElement | null } = { current: null };
const harnessTriggerRef: { current: HTMLButtonElement | null } = { current: null };

function ReplaceHarness({
  readOnly,
  searchTarget,
  replaceTarget,
  onFocusBody,
}: {
  readOnly: boolean;
  searchTarget: EditorSearchTarget;
  replaceTarget: EditorReplaceTarget;
  onFocusBody: () => void;
}) {
  const [title, setTitle] = useState("alpha title");
  const { setSearchTarget, setReplaceTarget, ...search } = useDocumentSearch({
    title,
    readOnly,
    onCommitTitle: readOnly ? undefined : setTitle,
    titleInputRef: harnessTitleRef,
    triggerRef: harnessTriggerRef,
  });
  useEffect(() => {
    setSearchTarget(searchTarget);
    setReplaceTarget(readOnly ? null : replaceTarget);
    return () => {
      setSearchTarget(null);
      setReplaceTarget(null);
    };
  }, [readOnly, searchTarget, replaceTarget, setSearchTarget, setReplaceTarget]);

  return createElement(
    "div",
    null,
    createElement(
      "button",
      {
        ref: harnessTriggerRef,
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
          canReplace: search.canReplace,
          replaceOpen: search.replaceOpen,
          replacement: search.replacement,
          replaceNotice: search.replaceNotice,
          canReplaceCurrent: search.canReplaceCurrent,
          canReplaceAll: search.canReplaceAll,
          replaceInputRef: search.replaceInputRef,
          onToggleReplace: search.toggleReplace,
          onReplacementChange: search.changeReplacement,
          onReplaceCurrent: search.replaceCurrent,
          onReplaceAll: search.replaceAll,
        })
      : null,
    createElement(PageTitleInput, {
      title,
      readOnly,
      onCommit: setTitle,
      onFocusBody,
      inputRef: harnessTitleRef,
      matches: search.titleMatches,
      activeMatch: search.activeMatch,
    }),
  );
}

function platformModKey() {
  return /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) ? { metaKey: true } : { ctrlKey: true };
}

function EditorHooksHarness({
  editor,
  readOnly,
  onReplaceTarget,
  onBodyHandle,
  onSelection,
}: {
  editor: TestEditor;
  readOnly: boolean;
  onReplaceTarget: (target: EditorReplaceTarget | null) => void;
  onBodyHandle: (handle: EditorBodyHandle | null) => void;
  onSelection: (range: { anchor: number; head: number }) => void;
}) {
  useEditorReplaceTarget(editor, readOnly, onReplaceTarget);
  useEditorBodyHandle(editor, onBodyHandle, onSelection);
  return null;
}

describe("safe paste pipeline (HTML, Word, Google Docs, Markdown, plain text)", () => {
  let host: HTMLDivElement;
  let doc: Y.Doc;
  let editor: TestEditor;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    doc = new Y.Doc();
    editor = createTestEditor(doc);
    editor.mount(host);
  });

  afterEach(() => {
    editor.unmount();
    host.remove();
    doc.destroy();
  });

  it("sanitizes unsafe HTML tags, event handlers, javascript: links, and converts external images to inert links", () => {
    const dirty = [
      '<p onclick="alert(1)">Safe text</p>',
      "<script>window.__xss = true;</script>",
      '<iframe src="https://evil.example/frame"></iframe>',
      '<p><a href="javascript:alert(1)">BadLink</a> and <a href="https://example.com/ok">GoodLink</a></p>',
      '<p><img src="https://tracker.example/pixel.png" alt="Tracking Photo"></p>',
      '<p><img src="data:image/svg+xml,<svg onload=alert(1)>" alt="DataImg"></p>',
    ].join("");

    const cleaned = sanitizePastedHtml(dirty, "https://veylo.example/ws/pages/p1");
    expect(cleaned).not.toContain("<script");
    expect(cleaned).not.toContain("<iframe");
    expect(cleaned).not.toContain("<img");
    expect(cleaned).not.toContain("onclick");
    expect(cleaned).not.toContain("javascript:");
    expect(cleaned).toContain("BadLink");
    expect(cleaned).toContain('href="https://example.com/ok"');
    expect(cleaned).toContain('href="https://tracker.example/pixel.png"');
    expect(cleaned).toContain("Tracking Photo");
    expect(cleaned).toContain("DataImg");

    editor.setTextCursorPosition(editor.document[0].id, "start");
    dispatchPaste(editor, { "text/html": dirty, "text/plain": "fallback" });

    expect(editor.document.some((block) => block.type === "image")).toBe(false);
    const fullText = blockTexts(editor).join("\n");
    expect(fullText).toContain("Safe text");
    expect(fullText).toContain("BadLink");
    expect(fullText).toContain("Tracking Photo");
  });

  it("preserves Google Docs and Word formatting without bold-wrapping normal text or losing HTML to Markdown heuristics", () => {
    const googleDocsHtml =
      '<b id="docs-internal-guid-abcdef" style="font-weight:normal;">' +
      '<p><span style="font-weight:400">normal_var_name</span> ' +
      '<span style="font-weight:700">strongText</span> ' +
      '<span style="font-style:italic">italicText</span></p></b>';

    editor.setTextCursorPosition(editor.document[0].id, "start");
    dispatchPaste(editor, {
      "text/html": googleDocsHtml,
      "text/plain": "normal_var_name strongText italicText",
    });

    const textParts = inlineTextParts(editor, 0);
    const normalPart = textParts.find((part) => part.text.includes("normal_var_name"));
    const boldPart = textParts.find((part) => part.text.includes("strongText"));
    const italicPart = textParts.find((part) => part.text.includes("italicText"));
    expect(normalPart?.styles.bold).toBeFalsy();
    expect(boldPart?.styles.bold).toBe(true);
    expect(italicPart?.styles.italic).toBe(true);
  });

  it("pastes plain text snake_case cleanly without Markdown italic mangling, and converts Markdown headings/lists safely", () => {
    editor.setTextCursorPosition(editor.document[0].id, "start");
    dispatchPaste(editor, { "text/plain": "user_account_id and page_title_text" });
    expect(blockTexts(editor)[0]).toBe("user_account_id and page_title_text");

    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "" }]);
    editor.setTextCursorPosition(editor.document[0].id, "start");
    dispatchPaste(editor, {
      "text/plain":
        "# Section Title\n\n![pic](https://cdn.example/pic.png)\n\n[bad](javascript:alert(1))",
    });
    expect(editor.document[0].type).toBe("heading");
    expect(editor.document.some((block) => block.type === "image")).toBe(false);
    expect(blockTexts(editor).join("\n")).toContain("pic");
    expect(blockTexts(editor).join("\n")).toContain("bad");
  });

  it("pastes raw plain text inside a code block without HTML or Markdown conversion", () => {
    editor.replaceBlocks(editor.document, [{ type: "codeBlock", content: "" }]);
    editor.setTextCursorPosition(editor.document[0].id, "start");
    dispatchPaste(editor, {
      "text/html": "<h1>Ignored</h1>",
      "text/plain": "# literal_comment",
    });
    expect(editor.document[0].type).toBe("codeBlock");
    expect(blockTexts(editor)[0]).toBe("# literal_comment");
  });

  it("handles picture/source elements, anchors without href, and safe vs unsafe inline styles", () => {
    const html = [
      '<picture><source srcset="https://cdn.example/a.webp"><img src="https://cdn.example/a.jpg" alt="Pic"></picture>',
      "<picture></picture>",
      "<p><a>NoHref</a></p>",
      '<p style="text-align:center;background:url(javascript:alert(1))">Aligned</p>',
      '<span style="text-decoration:underline line-through">Decorated</span>',
      '<img src="javascript:alert(1)">',
    ].join("");
    const cleaned = sanitizePastedHtml(html, "https://veylo.example/ws/pages/p1");
    expect(cleaned).toContain('href="https://cdn.example/a.jpg"');
    expect(cleaned).toContain("<p>NoHref</p>");
    expect(cleaned).toContain("text-align:center");
    expect(cleaned).not.toContain("url(");
    expect(cleaned).toContain("<u>");
    expect(cleaned).toContain("<s>");
  });
});

describe("multi-block selection, desktop shortcuts, and title-body focus", () => {
  let wrapper: HTMLDivElement;
  let titleEl: HTMLTextAreaElement;
  let editorHost: HTMLDivElement;
  let doc: Y.Doc;
  let editor: TestEditor;

  beforeEach(() => {
    wrapper = document.createElement("div");
    wrapper.setAttribute("data-testid", "document");
    titleEl = document.createElement("textarea");
    titleEl.setAttribute("data-editor-title", "");
    titleEl.value = "ページ見出し";
    editorHost = document.createElement("div");
    wrapper.append(titleEl, editorHost);
    document.body.append(wrapper);
    doc = new Y.Doc();
    editor = createTestEditor(doc);
    editor.mount(editorHost);
  });

  afterEach(() => {
    editor.unmount();
    wrapper.remove();
    doc.destroy();
  });

  it("duplicates and deletes multiple selected blocks in one undo step", () => {
    editor.replaceBlocks(editor.document, [
      { type: "paragraph", content: "One" },
      { type: "paragraph", content: "Two" },
      { type: "paragraph", content: "Three" },
    ]);
    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear();

    editor.setSelection(editor.document[0].id, editor.document[1].id);
    expect(getSelectedTopLevelBlocks(editor)).toHaveLength(2);

    duplicateEditorBlock(editor);
    expect(blockTexts(editor)).toStrictEqual(["One", "Two", "One", "Two", "Three"]);

    expect(editor.undo()).toBe(true);
    expect(blockTexts(editor)).toStrictEqual(["One", "Two", "Three"]);

    editor.setSelection(editor.document[0].id, editor.document[1].id);
    deleteEditorBlock(editor);
    expect(blockTexts(editor)).toStrictEqual(["Three"]);

    expect(editor.undo()).toBe(true);
    expect(blockTexts(editor)).toStrictEqual(["One", "Two", "Three"]);
  });

  it("moves focus from the start of the first block up to the end of the page title on ArrowUp", () => {
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "Body start" }]);
    editor.setTextCursorPosition(editor.document[0].id, "start");
    editor.focus();

    editor.prosemirrorView.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }),
    );

    expect(document.activeElement).toBe(titleEl);
    expect(titleEl.selectionStart).toBe(titleEl.value.length);
    expect(titleEl.selectionEnd).toBe(titleEl.value.length);
  });

  it("executes Mod+D duplicate and Mod+Shift+Backspace/Delete shortcuts via keyboard", () => {
    const mod = platformModKey();
    editor.replaceBlocks(editor.document, [
      { type: "paragraph", content: "First" },
      { type: "paragraph", content: "Second" },
    ]);
    editor.setTextCursorPosition(editor.document[0].id, "end");
    editor.focus();

    editor.prosemirrorView.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "d", ...mod, bubbles: true, cancelable: true }),
    );
    expect(blockTexts(editor)).toStrictEqual(["First", "First", "Second"]);

    editor.prosemirrorView.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Backspace",
        shiftKey: true,
        ...mod,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(blockTexts(editor)).toStrictEqual(["First", "Second"]);

    editor.prosemirrorView.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Delete",
        shiftKey: true,
        ...mod,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(blockTexts(editor)).toStrictEqual(["Second"]);
  });

  it("exposes useEditorReplaceTarget and useEditorBodyHandle with readOnly and bounds guards", () => {
    editor.replaceBlocks(editor.document, [{ type: "paragraph", content: "hello world hello" }]);
    const hookHost = document.createElement("div");
    document.body.append(hookHost);
    const hookRoot = createRoot(hookHost);
    const box: {
      replaceTarget: EditorReplaceTarget | null;
      bodyHandle: EditorBodyHandle | null;
    } = { replaceTarget: null, bodyHandle: null };
    const onSelection = vi.fn();

    flushSync(() =>
      hookRoot.render(
        createElement(EditorHooksHarness, {
          editor,
          readOnly: false,
          onReplaceTarget: (next) => {
            box.replaceTarget = next;
          },
          onBodyHandle: (next) => {
            box.bodyHandle = next;
          },
          onSelection,
        }),
      ),
    );

    assert(box.replaceTarget !== null);
    assert(box.bodyHandle !== null);

    box.bodyHandle.focusStart();
    expect(box.bodyHandle.isFocused()).toBe(true);
    expect(box.bodyHandle.getSelectionRange()).not.toBeNull();
    box.bodyHandle.restoreSelectionRange(4, 4);
    expect(box.replaceTarget.replaceRange(-1, 2, "x")).toBe(false);
    expect(box.replaceTarget.replaceAllRanges([{ from: 2, to: 7 }], "hi")).toBe(1);
    expect(blockTexts(editor)[0]).toContain("hi");

    flushSync(() =>
      hookRoot.render(
        createElement(EditorHooksHarness, {
          editor,
          readOnly: true,
          onReplaceTarget: (next) => {
            box.replaceTarget = next;
          },
          onBodyHandle: (next) => {
            box.bodyHandle = next;
          },
          onSelection,
        }),
      ),
    );
    expect(box.replaceTarget).toBeNull();

    flushSync(() => hookRoot.unmount());
    hookHost.remove();
  });
});

describe("gated Find & Replace and shortcut separation", () => {
  let uiHost: HTMLDivElement;
  let editorHost: HTMLDivElement;
  let root: Root;
  let doc: Y.Doc;
  let editor: TestEditor;

  beforeEach(() => {
    uiHost = document.createElement("div");
    editorHost = document.createElement("div");
    document.body.append(uiHost, editorHost);
    root = createRoot(uiHost);
    doc = new Y.Doc();
    editor = createTestEditor(doc);
    editor.mount(editorHost);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    editor.unmount();
    uiHost.remove();
    editorHost.remove();
    doc.destroy();
  });

  it("matches OS-specific replace shortcuts without conflicting with Find, Quick Open, or macOS Cmd+H", () => {
    expect(
      isPageReplaceShortcut(new KeyboardEvent("keydown", { key: "h", ctrlKey: true }), false),
    ).toBe(true);
    expect(
      isPageReplaceShortcut(new KeyboardEvent("keydown", { key: "h", metaKey: true }), true),
    ).toBe(false);
    expect(
      isPageReplaceShortcut(
        new KeyboardEvent("keydown", { key: "ƒ", code: "KeyF", metaKey: true, altKey: true }),
        true,
      ),
    ).toBe(true);
    expect(
      isPageReplaceShortcut(new KeyboardEvent("keydown", { key: "f", ctrlKey: true }), false),
    ).toBe(false);
    expect(
      isPageReplaceShortcut(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }), false),
    ).toBe(false);
    expect(
      isPageReplaceShortcut(
        new KeyboardEvent("keydown", { key: "h", ctrlKey: true, isComposing: true }),
        false,
      ),
    ).toBe(false);
  });

  it("replaces matches in title and body atomically with 1 undo step, while blocking replace in readOnly mode", async () => {
    editor.replaceBlocks(editor.document, [
      { type: "paragraph", content: "alpha beta alpha" },
      { type: "paragraph", content: "alpha gamma" },
    ]);
    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.clear();

    const { searchTarget, replaceTarget } = createSearchAndReplaceTargets(editor);
    const onFocusBody = vi.fn();

    flushSync(() =>
      root.render(
        createElement(ReplaceHarness, {
          readOnly: false,
          searchTarget,
          replaceTarget,
          onFocusBody,
        }),
      ),
    );
    await Promise.resolve();

    const titleEl = requireElement(uiHost, "[data-editor-title]", HTMLTextAreaElement);
    titleEl.focus();
    titleEl.setSelectionRange(titleEl.value.length, titleEl.value.length);
    // IME Enter must NOT jump focus to body.
    titleEl.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onFocusBody).toHaveBeenCalledTimes(0);

    // ArrowDown at end of title moves focus to body.
    titleEl.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
    );
    expect(onFocusBody).toHaveBeenCalledTimes(1);

    titleEl.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    expect(onFocusBody).toHaveBeenCalledTimes(2);

    requireElement(uiHost, 'button[aria-label="ページ内を検索"]', HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const searchInput = requireElement(uiHost, 'input[type="search"]', HTMLInputElement);
    await userEvent.fill(searchInput, "alpha");

    requireElement(uiHost, 'button[aria-label="置換を開く"]', HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const replaceInput = requireElement(
      uiHost,
      'input[aria-label="置換後の文字列"]',
      HTMLInputElement,
    );
    await userEvent.fill(replaceInput, "OMEGA");

    // Replace current (title match) via Enter in replace input.
    replaceInput.focus();
    await userEvent.keyboard("{Enter}");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(titleEl.value).toBe("OMEGA title");

    // Replace all remaining body matches in 1 atomic undo step.
    requireElement(uiHost, 'button[aria-label="すべて置換"]', HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(blockTexts(editor)).toStrictEqual(["OMEGA beta OMEGA", "OMEGA gamma"]);

    expect(editor.undo()).toBe(true);
    expect(blockTexts(editor)).toStrictEqual(["alpha beta alpha", "alpha gamma"]);

    flushSync(() =>
      root.render(
        createElement(ReplaceHarness, {
          readOnly: true,
          searchTarget,
          replaceTarget,
          onFocusBody,
        }),
      ),
    );
    expect(uiHost.querySelector('[data-testid="document-replace-row"]')).toBeNull();
    expect(uiHost.querySelector('button[aria-label="置換を開く"]')).toBeNull();
  });
});

describe("editor position memory lifecycle", () => {
  it("restores per-page coordinates and discards immediately on lock, account switch, or workspace switch", () => {
    const memory = createEditorPositionMemory();
    const scopeA = {
      phase: "open",
      accountId: "acc-1",
      workspaceId: "ws-1",
      session: { userId: "u-1", deviceId: "d-1", approved: true },
    };

    memory.save(
      "page-1",
      { scrollY: 420, focusTarget: "body", bodyAnchor: 24, bodyHead: 24 },
      scopeA,
    );
    expect(memory.read("page-1", scopeA)).toStrictEqual({
      scrollY: 420,
      focusTarget: "body",
      bodyAnchor: 24,
      bodyHead: 24,
    });

    expect(memory.read("page-1", { ...scopeA, workspaceId: "ws-2" })).toBeNull();
    expect(memory.size()).toBe(0);

    memory.save(
      "page-2",
      { scrollY: 180, focusTarget: "title", titleStart: 3, titleEnd: 3 },
      scopeA,
    );
    expect(memory.read("page-2", { ...scopeA, accountId: "acc-2" })).toBeNull();
    expect(memory.size()).toBe(0);

    memory.save(
      "page-3",
      { scrollY: 300, focusTarget: "body", bodyAnchor: 10, bodyHead: 10 },
      scopeA,
    );
    memory.remove("page-3");
    expect(memory.read("page-3", scopeA)).toBeNull();

    for (let i = 0; i < 70; i++) {
      memory.save(`p-${i}`, { scrollY: i, focusTarget: "none" }, scopeA);
    }
    expect(memory.size()).toBe(64);
    expect(memory.read("p-0", scopeA)).toBeNull();
    expect(memory.read("p-69", scopeA)).toStrictEqual({ scrollY: 69, focusTarget: "none" });

    memory.syncScope({ ...scopeA, phase: "locked" });
    expect(memory.size()).toBe(0);
    expect(memory.read("p-69", scopeA)).toBeNull();
  });
});
