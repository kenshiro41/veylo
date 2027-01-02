import { BlockNoteEditor, BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { withCollaboration, yXmlFragmentToBlocks } from "@blocknote/core/yjs";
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
} from "vite-plus/test";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { extractDocumentHeadings } from "@/application/pages/editor-block-models";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { renderMathInto, sanitizeMathContainer } from "@/application/pages/math-render.client";
import {
  loadPage,
  mergePage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import { shareBlocks } from "@/application/pages/share-snapshot.client";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  getBlockActionCapabilities,
  getEditorHistoryState,
  moveEditorBlock,
  runEditorUndo,
} from "@/ui/editor/editor-block-actions.client";
import {
  closeEditorInsertMenu,
  getEditorBlockCommands,
  getEditorInsertMenuState,
} from "@/ui/editor/editor-commands.client";
import { EditorView } from "@/ui/editor/editor.client";
import { PagePreview } from "@/ui/page-preview.client";
import { createItem } from "@veylo/core";
import { decryptItem, encryptItem } from "@veylo/crypto";
import { isRecord } from "@veylo/shared";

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

function mountEditorView(blocks: Array<Record<string, unknown>>, readOnly = false) {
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
  root = createRoot(container);
  flushSync(() => {
    root?.render(createElement(EditorView, { editor, dark: false, readOnly }));
  });
  editor.replaceBlocks(editor.document, blocks);
  yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
  activeEditor = editor;
  activeDoc = doc;
  return { editor, doc };
}

function inputMath(input: HTMLInputElement, value: string) {
  Reflect.set(HTMLInputElement.prototype, "value", value, input);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function waitForMath(selector: string): Promise<Element> {
  let found: Element | null = null;
  await expect
    .poll(() => {
      found = container.querySelector(selector);
      return found !== null;
    })
    .toBe(true);
  assert(found, `Expected element matching ${selector}`);
  return found;
}

function findDuplicatedMathId(blocks: readonly { id: string; type: string }[], originalId: string) {
  return blocks.find((block) => block.type === "math" && block.id !== originalId)?.id;
}

function getInlineMathLatexes(editor: typeof editorSchema.BlockNoteEditor): string[] {
  const latexes: string[] = [];
  editor.prosemirrorState.doc.descendants((node) => {
    if (node.type.name === "inlineMath") latexes.push(String(node.attrs.latex));
  });
  return latexes;
}

function getInlineMathPositions(editor: typeof editorSchema.BlockNoteEditor): number[] {
  const positions: number[] = [];
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === "inlineMath") positions.push(pos);
  });
  return positions;
}

function getInlineMathTrigger(index: number): HTMLButtonElement {
  const trigger = container.querySelectorAll<HTMLButtonElement>(".bn-inline-math-trigger")[index];
  assert(trigger, `Expected inline math trigger at index ${index}`);
  return trigger;
}

function getPopoverHeight(): number {
  return (
    container.querySelector<HTMLElement>(".bn-math-popover")?.getBoundingClientRect().height ?? 0
  );
}

function getPopoverLayoutMetrics(trigger: HTMLElement) {
  const popoverRect = container
    .querySelector<HTMLElement>(".bn-math-popover")
    ?.getBoundingClientRect();
  const primaryRect = container
    .querySelector<HTMLButtonElement>(".bn-math-action-primary")
    ?.getBoundingClientRect();
  const anchorRect = trigger.getBoundingClientRect();
  return {
    withinViewport:
      popoverRect !== undefined &&
      popoverRect.top >= 8 &&
      popoverRect.bottom <= window.innerHeight - 8,
    aboveAnchor: popoverRect !== undefined && popoverRect.bottom <= anchorRect.top,
    primaryVisible:
      primaryRect !== undefined &&
      primaryRect.top >= 8 &&
      primaryRect.bottom <= window.innerHeight - 8,
  };
}

function findFirstParagraphElement(doc: Y.Doc): Y.XmlElement {
  const blockGroup = doc.getXmlFragment("body").get(0);
  assert(blockGroup instanceof Y.XmlElement, "Expected body block group");
  const blockContainer = blockGroup.get(0);
  assert(blockContainer instanceof Y.XmlElement, "Expected block container");
  const paragraph = blockContainer.get(0);
  assert(paragraph instanceof Y.XmlElement, "Expected paragraph element");
  return paragraph;
}

function findInlineMathElementIndex(paragraph: Y.XmlElement, latex: string): number {
  for (let index = 0; index < paragraph.length; index++) {
    const child = paragraph.get(index);
    if (
      child instanceof Y.XmlElement &&
      child.nodeName === "inlineMath" &&
      child.getAttribute("latex") === latex
    ) {
      return index;
    }
  }
  return -1;
}

function applyRemoteLeadingTextInsert(doc: Y.Doc, peer: Y.Doc, text: string): void {
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  const paragraph = findFirstParagraphElement(peer);
  const leadingText = paragraph.get(0);
  assert(leadingText instanceof Y.XmlText, "Expected leading paragraph text");
  peer.transact(() => {
    leadingText.insert(leadingText.length, text);
  });
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), "remote");
}

describe("math block and inlineMath", () => {
  it("renders local MathML safely and blocks dangerous HTML/network/macro commands", async () => {
    const host = document.createElement("div");
    const ok = await renderMathInto(host, "\\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}", {
      displayMode: true,
    });
    expect(ok).toStrictEqual({ status: "ok" });
    expect(host.querySelector("math")).not.toBeNull();
    expect(host.querySelector("mfrac")).not.toBeNull();
    expect(host.querySelector("a, img, script, iframe")).toBeNull();

    for (const unsafe of [
      "\\href{javascript:alert(1)}{click}",
      "\\url{https://evil.example/a}",
      "\\includegraphics{https://evil.example/x.png}",
      "\\htmlStyle{background:url(https://evil.example)}{x}",
      "\\gdef\\boom{\\boom\\boom}\\boom",
    ]) {
      const blocked = await renderMathInto(host, unsafe, { displayMode: false });
      expect(blocked.status).toBe("error");
      expect(host.querySelector("math, a, img, script")).toBeNull();
      expect(host.querySelector("code.bn-math-fallback")?.textContent).toBe(unsafe);
    }

    const syntaxErr = await renderMathInto(host, "\\frac{1}{", { displayMode: true });
    expect(syntaxErr).toStrictEqual({ status: "error", message: "数式の構文を確認してください" });
    expect(host.querySelector("code.bn-math-fallback")?.textContent).toBe("\\frac{1}{");

    // Empty and stale renders behave cleanly without mutating stale containers.
    const emptyRes = await renderMathInto(host, "   ", { displayMode: false });
    expect(emptyRes).toStrictEqual({ status: "empty" });
    expect(host.childNodes).toHaveLength(0);
    const staleHost = document.createElement("div");
    staleHost.textContent = "keep";
    await renderMathInto(staleHost, "x^2", { displayMode: false, isStale: () => true });
    expect(staleHost.textContent).toBe("keep");

    // Post-render sanitizer strips disallowed elements, event handlers, URL attrs, and unsafe styles.
    const dirty = document.createElement("div");
    const safeSpan = document.createElement("span");
    safeSpan.setAttribute("onclick", "alert(1)");
    safeSpan.setAttribute("href", "https://evil.example");
    safeSpan.setAttribute("style", "background:url(https://evil.example/x.png)");
    const badLink = document.createElement("a");
    badLink.href = "https://evil.example";
    const badImg = document.createElement("img");
    badImg.src = "https://evil.example/p.png";
    safeSpan.append(badLink, badImg);
    dirty.append(safeSpan);
    sanitizeMathContainer(dirty);
    expect(dirty.querySelector("a, img")).toBeNull();
    expect(safeSpan.getAttribute("onclick")).toBeNull();
    expect(safeSpan.getAttribute("href")).toBeNull();
    expect(safeSpan.getAttribute("style")).toBeNull();
  });

  it("inserts block math via command catalog with auto-open, supports button/blur commit and HTML fallback parsing", async () => {
    const { editor } = mountEditorView([{ id: "p-empty", type: "paragraph", content: "" }]);
    const mathCmd = getEditorBlockCommands(editor).find((c) => c.key === "math");
    assert(mathCmd, "Expected math command");
    flushSync(() => {
      mathCmd.execute(editor, "p-empty");
    });

    await expect
      .poll(() => container.querySelector<HTMLTextAreaElement>(".bn-math-input") !== null)
      .toBe(true);
    const textarea = container.querySelector<HTMLTextAreaElement>(".bn-math-input");
    assert(textarea, "Expected auto-opened math textarea");
    textarea.value = "\\alpha + 1";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    const doneBtn = container.querySelector<HTMLButtonElement>(".bn-math-action-primary");
    assert(doneBtn, "Expected done button");
    doneBtn.click();
    expect(editor.document[0]).toMatchObject({ type: "math", props: { latex: "\\alpha + 1" } });

    // Cancel button reverts edits and displays inline error message for invalid LaTeX.
    const displayBtn = container.querySelector<HTMLButtonElement>(".bn-math-display");
    assert(displayBtn, "Expected display button");
    displayBtn.click();
    textarea.value = "\\frac{1}{";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    expect(container.querySelector<HTMLElement>(".bn-math-error")?.hidden).toBe(false);
    const cancelBtn = container.querySelector<HTMLButtonElement>(".bn-math-action-btn");
    assert(cancelBtn, "Expected cancel button");
    cancelBtn.click();
    expect(editor.document[0]).toMatchObject({ type: "math", props: { latex: "\\alpha + 1" } });

    // Switching to readOnly while editing cancels the draft without mutating.
    displayBtn.click();
    textarea.value = "\\theta";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    flushSync(() => {
      root?.render(createElement(EditorView, { editor, dark: false, readOnly: true }));
    });
    await expect
      .poll(() => container.querySelector<HTMLButtonElement>(".bn-math-display")?.disabled)
      .toBe(true);
    expect(editor.document[0]).toMatchObject({ type: "math", props: { latex: "\\alpha + 1" } });
    flushSync(() => {
      root?.render(createElement(EditorView, { editor, dark: false, readOnly: false }));
    });
    await expect
      .poll(() => container.querySelector<HTMLButtonElement>(".bn-math-display")?.disabled)
      .toBe(false);

    // Clicking display button while editing commits the current draft.
    const liveDisplayBtn = container.querySelector<HTMLButtonElement>(".bn-math-display");
    const liveTextarea = container.querySelector<HTMLTextAreaElement>(".bn-math-input");
    assert(liveDisplayBtn, "Expected live display button");
    assert(liveTextarea, "Expected live textarea");
    liveDisplayBtn.click();
    liveTextarea.value = "\\gamma";
    liveTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    liveDisplayBtn.click();
    expect(editor.document[0]).toMatchObject({ type: "math", props: { latex: "\\gamma" } });

    // Focus leaving the block commits via deferred blur frame.
    liveDisplayBtn.click();
    liveTextarea.value = "\\delta";
    liveTextarea.dispatchEvent(new Event("input", { bubbles: true }));
    liveTextarea.blur();
    await expect.poll(() => editor.document[0]?.props).toMatchObject({ latex: "\\delta" });

    // HTML parser handles fallback elements without data-latex attribute.
    const parsedFallback = editor.tryParseHTMLToBlocks(
      '<figure data-block-type="math">$$x + y$$</figure><p><span data-inline-math="true">$z^2$</span></p>',
    );
    expect(parsedFallback[0]).toMatchObject({ type: "math", props: { latex: "x + y" } });
    expect(parsedFallback[1]?.content).toStrictEqual([
      { type: "inlineMath", content: undefined, props: { latex: "z^2" } },
    ]);
  });

  it("supports block math editing, escape cancel, Mod+Enter commit, move, duplicate, undo, and readOnly lock", async () => {
    const { editor } = mountEditorView([
      { id: "p-1", type: "paragraph", content: "前の段落" },
      { id: "m-1", type: "math", props: { latex: "E = mc^2" } },
    ]);

    await waitForMath('figure.bn-math-block[data-latex="E = mc^2"] math');

    const displayBtn = container.querySelector<HTMLButtonElement>(".bn-math-display");
    assert(displayBtn, "Expected math display trigger");
    displayBtn.click();

    const textarea = container.querySelector<HTMLTextAreaElement>(".bn-math-input");
    assert(textarea, "Expected math textarea");
    expect(textarea.value).toBe("E = mc^2");

    // Escape cancels draft without mutating the document.
    textarea.value = "x + y";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(editor.getBlock("m-1")?.props).toMatchObject({ latex: "E = mc^2" });

    // Reopen and commit with Ctrl+Enter in one undo step.
    displayBtn.click();
    textarea.value = "a^2 + b^2 = c^2";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
    );
    expect(editor.getBlock("m-1")?.props).toMatchObject({ latex: "a^2 + b^2 = c^2" });
    await waitForMath('figure.bn-math-block[data-latex="a^2 + b^2 = c^2"] math');

    // IME composition keys do not commit or cancel block math prematurely.
    displayBtn.click();
    textarea.value = "\\alpha";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true }),
    );
    expect(container.querySelector<HTMLElement>(".bn-math-editor")?.hidden).toBe(false);
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(editor.getBlock("m-1")?.props).toMatchObject({ latex: "a^2 + b^2 = c^2" });

    // Move, duplicate, delete, and undo work cleanly.
    expect(getBlockActionCapabilities(editor, "m-1").canTurnInto).toBe(false);
    moveEditorBlock(editor, "up", "m-1");
    expect(editor.document[0]?.id).toBe("m-1");

    duplicateEditorBlock(editor, "m-1");
    expect(editor.document.filter((b) => b.type === "math")).toHaveLength(2);

    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
    const dupId = findDuplicatedMathId(editor.document, "m-1");
    assert(dupId, "Expected duplicated math block");
    deleteEditorBlock(editor, dupId);
    expect(editor.document.filter((b) => b.type === "math")).toHaveLength(1);

    expect(getEditorHistoryState(editor).canUndo).toBe(true);
    runEditorUndo(editor);
    expect(editor.document.filter((b) => b.type === "math")).toHaveLength(2);

    // Read-only disables editing trigger and ignores clicks.
    flushSync(() => {
      root?.render(createElement(EditorView, { editor, dark: false, readOnly: true }));
    });
    await Promise.resolve();
    const lockedBtn = container.querySelector<HTMLButtonElement>(".bn-math-display");
    expect(lockedBtn?.disabled).toBe(true);
    expect(lockedBtn?.getAttribute("tabindex")).toBe("-1");
    lockedBtn?.click();
    expect(container.querySelector<HTMLElement>(".bn-math-editor")?.hidden).toBe(true);
  });

  it("flushes uncommitted block math drafts on veylo:flush without data loss", async () => {
    const { editor } = mountEditorView([{ id: "m-flush", type: "math", props: { latex: "x" } }]);
    await waitForMath("figure.bn-math-block math");

    const displayBtn = container.querySelector<HTMLButtonElement>(".bn-math-display");
    assert(displayBtn, "Expected math display button");
    displayBtn.click();

    const textarea = container.querySelector<HTMLTextAreaElement>(".bn-math-input");
    assert(textarea, "Expected math textarea");
    textarea.value = "\\alpha + \\beta";
    textarea.dispatchEvent(new Event("input", { bubbles: true }));

    window.dispatchEvent(new Event("veylo:flush"));
    expect(editor.getBlock("m-flush")?.props).toMatchObject({ latex: "\\alpha + \\beta" });
  });

  it("supports non-mutating inline math insert, click edit, delete, and readOnly lock", async () => {
    const { editor } = mountEditorView([
      {
        id: "p-inline",
        type: "paragraph",
        content: ["式 ", { type: "inlineMath", props: { latex: "x^2" } }, " です"],
      },
    ]);

    await waitForMath('span.bn-inline-math[data-latex="x^2"] math');

    // Non-mutating open of inline_math command leaves document unchanged on cancel and inserts on Enter.
    const beforeDoc = JSON.stringify(editor.document);
    const inlineCmd = getEditorBlockCommands(editor).find((c) => c.key === "inline_math");
    assert(inlineCmd, "Expected inline_math command");
    flushSync(() => {
      inlineCmd.execute(editor, "p-inline");
    });
    expect(getEditorInsertMenuState(editor)).toMatchObject({
      kind: "inline_math",
      targetBlockId: "p-inline",
    });
    const insertInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(insertInput, "Expected insert inline math input");
    // Regular keystrokes and empty Enter inside inline math popover do not submit prematurely.
    flushSync(() => {
      insertInput.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      insertInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      insertInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(getEditorInsertMenuState(editor).kind).toBe("closed");
    expect(JSON.stringify(editor.document)).toBe(beforeDoc);

    // Reopen and insert inline math after non-empty paragraph via Enter key.
    flushSync(() => {
      inlineCmd.execute(editor, "p-inline");
    });
    const insertInput2 = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(insertInput2, "Expected reopened insert inline math input");
    flushSync(() => {
      inputMath(insertInput2, "z = 1");
    });
    flushSync(() => {
      insertInput2.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitForMath('span.bn-inline-math[data-latex="z = 1"] math');

    // Insert into an empty paragraph replaces its inline content cleanly.
    const [emptyP] = editor.insertBlocks([{ type: "paragraph", content: "" }], "p-inline", "after");
    flushSync(() => {
      inlineCmd.execute(editor, emptyP.id);
    });
    const insertInput3 = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(insertInput3, "Expected empty-block inline math input");
    flushSync(() => {
      inputMath(insertInput3, "w = 2");
    });
    flushSync(() => {
      insertInput3.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitForMath('span.bn-inline-math[data-latex="w = 2"] math');
    // Insert inline at cursor (Slash Menu mode: "inline") with IME guard and live syntax error check.
    editor.setTextCursorPosition("p-inline", "end");
    flushSync(() => {
      inlineCmd.execute(editor);
    });
    const slashInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(slashInput, "Expected slash inline math input");
    flushSync(() => {
      inputMath(slashInput, "\\frac{1}{");
    });
    await expect
      .poll(() => container.querySelector<HTMLElement>(".bn-math-popover .bn-math-error")?.hidden)
      .toBe(false);
    flushSync(() => {
      slashInput.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      slashInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      slashInput.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      inputMath(slashInput, "u = 3");
    });
    flushSync(() => {
      slashInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await waitForMath('span.bn-inline-math[data-latex="u = 3"] math');

    // Empty and invalid inlineMath render placeholder and error marker safely.
    editor.insertBlocks(
      [
        {
          id: "p-inline-edge",
          type: "paragraph",
          content: [
            { type: "inlineMath", props: { latex: "" } },
            { type: "inlineMath", props: { latex: "\\frac{1}{" } },
          ],
        },
      ],
      "p-inline",
      "after",
    );
    await expect
      .poll(() => container.querySelector('span.bn-inline-math[data-math-error="true"]') !== null)
      .toBe(true);
    closeEditorInsertMenu(editor);

    // Click existing inline math chip to test Escape cancel, outside pointerdown dismiss, and edit commit.
    const trigger = container.querySelector<HTMLButtonElement>(".bn-inline-math-trigger");
    assert(trigger, "Expected inline math trigger");
    flushSync(() => {
      trigger.click();
    });
    const escapeInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(escapeInput, "Expected anchored popover input");
    flushSync(() => {
      escapeInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".bn-math-popover")).toBeNull();

    // Pointerdown inside the popover keeps it open; outside dismisses it.
    flushSync(() => {
      trigger.click();
    });
    const popoverEl = container.querySelector<HTMLElement>(".bn-math-popover");
    assert(popoverEl, "Expected anchored math popover");
    flushSync(() => {
      popoverEl.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      popoverEl.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(container.querySelector(".bn-math-popover")).not.toBeNull();
    flushSync(() => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(container.querySelector(".bn-math-popover")).toBeNull();

    flushSync(() => {
      trigger.click();
    });

    const input = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(input, "Expected inline math popover input");
    expect(input.value).toBe("x^2");

    flushSync(() => {
      inputMath(input, "y^3");
    });
    const commitBtn = container.querySelector<HTMLButtonElement>(".bn-math-action-primary");
    assert(commitBtn, "Expected commit button");
    flushSync(() => {
      commitBtn.click();
    });

    await waitForMath('span.bn-inline-math[data-latex="y^3"] math');

    // Click again and delete the inline math node in one step, then undo to restore it.
    yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
    const updatedTrigger = container.querySelector<HTMLButtonElement>(".bn-inline-math-trigger");
    assert(updatedTrigger, "Expected updated inline math trigger");
    flushSync(() => {
      updatedTrigger.click();
    });
    const deleteBtn = container.querySelector<HTMLButtonElement>(".bn-math-action-danger");
    assert(deleteBtn, "Expected inline math delete button");
    flushSync(() => {
      deleteBtn.click();
    });
    expect(container.querySelector('span.bn-inline-math[data-latex="y^3"]')).toBeNull();
    runEditorUndo(editor);
    await waitForMath('span.bn-inline-math[data-latex="y^3"] math');

    // Read-only disables inline math editing.
    flushSync(() => {
      root?.render(createElement(EditorView, { editor, dark: true, readOnly: true }));
    });
    await Promise.resolve();
    const roTrigger = container.querySelector<HTMLButtonElement>(".bn-inline-math-trigger");
    expect(roTrigger?.disabled).toBe(true);
    expect(roTrigger?.getAttribute("tabindex")).toBe("-1");
  });

  it("round-trips HTML, Markdown/Notion import, search, TOC, PagePreview, shareBlocks, and encrypted Yjs CRDT", async () => {
    const { editor } = mountEditorView([
      {
        id: "h-math",
        type: "heading",
        props: { level: 2 },
        content: ["式 ", { type: "inlineMath", props: { latex: "E = mc^2" } }],
      },
      { id: "m-rt", type: "math", props: { latex: "\\int_0^1 x^2 dx" } },
      {
        id: "p-rt",
        type: "paragraph",
        content: ["値 ", { type: "inlineMath", props: { latex: "a^2 + b^2 = c^2" } }, " です"],
      },
    ]);

    // HTML round-trip preserves math block and inlineMath.
    const html = editor.blocksToHTMLLossy(editor.document);
    expect(html).toContain('data-block-type="math"');
    expect(html).toContain('data-inline-math="true"');
    const fromHtml = editor.tryParseHTMLToBlocks(html);
    expect(fromHtml[1]).toMatchObject({ type: "math", props: { latex: "\\int_0^1 x^2 dx" } });
    expect(fromHtml[2]?.content).toStrictEqual([
      { type: "text", text: "値 ", styles: {} },
      { type: "inlineMath", content: undefined, props: { latex: "a^2 + b^2 = c^2" } },
      { type: "text", text: " です", styles: {} },
    ]);

    // Markdown export preserves readable LaTeX; Notion import parses display and inline math cleanly.
    const markdown = editor.blocksToMarkdownLossy(editor.document);
    expect(markdown).toContain("E = mc^2");
    expect(markdown).toContain("a^2 + b^2 = c^2");
    const imported = await prepareNotionImport(
      new File(
        ["# 数学ノート\n\n$$\nE = mc^2\n$$\n\nインライン $a^2 + b^2 = c^2$ と $10 の価格"],
        "math.md",
        { type: "text/markdown" },
      ),
    );
    expect(imported.pages[0]?.blocks).toMatchObject([
      { type: "math", props: { latex: "E = mc^2" } },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "インライン " },
          { type: "inlineMath", props: { latex: "a^2 + b^2 = c^2" } },
          { type: "text", text: " と $10 の価格" },
        ],
      },
    ]);

    // Search and TOC extraction include math LaTeX.
    const item = { ...createItem(), blocks: editor.document };
    expect(matchesPageSearch(item, "int_0^1")).toBe(true);
    expect(matchesPageSearch(item, "a^2 + b^2")).toBe(true);
    expect(extractDocumentHeadings(item.blocks)[0]?.text).toBe("式 E = mc^2");

    // shareBlocks preserves math and inlineMath safely.
    const shared = shareBlocks(item.blocks, (ref) => ref);
    expect(shared[1]).toMatchObject({ type: "math", props: { latex: "\\int_0^1 x^2 dx" } });

    // PagePreview renders inert MathML for both populated and empty block/inline math.
    const previewItem = {
      ...item,
      blocks: [
        ...item.blocks,
        { id: "m-empty-p", type: "math", props: { latex: "" } },
        {
          id: "p-empty-im",
          type: "paragraph",
          content: [{ type: "inlineMath", props: { latex: "" } }],
        },
      ],
    };
    flushSync(() => root?.render(createElement(PagePreview, { item: previewItem })));
    await waitForMath("figure.bn-math-block math");
    await waitForMath("span.bn-inline-math math");
    expect(container.textContent).toContain("空の数式");

    // Yjs CRDT encrypted persistence and concurrent multi-device merge.
    const vaultId = crypto.randomUUID();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
      "encrypt",
      "decrypt",
    ]);
    const pageA = loadPage(item, crypto.randomUUID());
    prepareBody(pageA);
    const snapA = snapshotPage(pageA);
    const encrypted = await encryptItem(key, vaultId, 1, pageA.id, snapA);
    const pageB = loadPage(await decryptItem(key, encrypted), encrypted.revisionId);
    mergePage(pageA, pageB);
    expect(readPage(pageA).blocks[1]).toMatchObject({
      type: "math",
      props: { latex: "\\int_0^1 x^2 dx" },
    });

    // Legacy missing latex prop normalizes cleanly once hydrated into CRDT body.
    const legacyMath = loadPage(
      { ...createItem(), blocks: [{ id: "m-legacy", type: "math", props: {} }] },
      crypto.randomUUID(),
    );
    prepareBody(legacyMath);
    expect(readPage(legacyMath).blocks[0]).toMatchObject({
      type: "math",
      props: { latex: "" },
    });
    const legacySnap = snapshotPage(legacyMath);
    const firstLegacyBlock = legacySnap.blocks[0];
    assert(isRecord(firstLegacyBlock), "Expected legacy math block record");
    const reloadedWithoutDefault = loadPage(
      {
        ...legacySnap,
        blocks: [{ ...firstLegacyBlock, props: {} }],
      },
      legacyMath.base,
    );
    expect(readPage(reloadedWithoutDefault).blocks[0]).toMatchObject({
      type: "math",
      props: { latex: "" },
    });

    // A legacy client schema without math/inlineMath omits unknown nodes from yXmlFragmentToBlocks,
    // which causes loadPage's strict CRDT-vs-blocks equality check to reject rather than silently drop math.
    const legacySchema = BlockNoteSchema.create({ blockSpecs: defaultBlockSpecs });
    const legacyEditor = BlockNoteEditor.create({ schema: legacySchema });
    const legacyBlocks = yXmlFragmentToBlocks(legacyEditor, pageA.doc.getXmlFragment("body"));
    expect(legacyBlocks.some((block) => block.id === "m-rt")).toBe(false);
    expect(JSON.stringify(legacyBlocks)).not.toBe(JSON.stringify(snapA.blocks));
    pageA.doc.destroy();
    pageB.doc.destroy();
    legacyMath.doc.destroy();
    reloadedWithoutDefault.doc.destroy();
  });

  it("tracks an inline math popover target across remote Yjs shifts for commit and delete", async () => {
    const { editor, doc } = mountEditorView([
      {
        id: "p-track",
        type: "paragraph",
        content: [
          "前 ",
          { type: "inlineMath", props: { latex: "a^2" } },
          " 中 ",
          { type: "inlineMath", props: { latex: "b^2" } },
          " 後",
        ],
      },
    ]);
    await waitForMath('span.bn-inline-math[data-latex="a^2"] math');
    await waitForMath('span.bn-inline-math[data-latex="b^2"] math');
    const [firstPos, secondPos] = getInlineMathPositions(editor);
    const shift = secondPos - firstPos;
    const peer = new Y.Doc();
    onTestFinished(() => peer.destroy());

    flushSync(() => getInlineMathTrigger(1).click());
    const initialInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(initialInput, "Expected anchored popover input");
    expect(initialInput.value).toBe("b^2");

    applyRemoteLeadingTextInsert(doc, peer, "あいうえ");
    await expect
      .poll(() => getInlineMathPositions(editor))
      .toStrictEqual([secondPos, secondPos + shift]);
    const shiftedInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(shiftedInput, "Expected popover to remain open after remote shift");
    expect(shiftedInput.value).toBe("b^2");

    flushSync(() => inputMath(shiftedInput, "c^2"));
    const commitButton = container.querySelector<HTMLButtonElement>(".bn-math-action-primary");
    assert(commitButton, "Expected commit button");
    flushSync(() => commitButton.click());
    await waitForMath('span.bn-inline-math[data-latex="c^2"] math');
    expect(getInlineMathLatexes(editor)).toStrictEqual(["a^2", "c^2"]);

    flushSync(() => getInlineMathTrigger(1).click());
    const reopenedInput = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(reopenedInput, "Expected reopened popover input");
    expect(reopenedInput.value).toBe("c^2");

    applyRemoteLeadingTextInsert(doc, peer, "かきくけ");
    await expect
      .poll(() => getInlineMathPositions(editor))
      .toStrictEqual([secondPos + shift, secondPos + shift * 2]);
    const deleteButton = container.querySelector<HTMLButtonElement>(".bn-math-action-danger");
    assert(deleteButton, "Expected popover to remain open after second remote shift");
    flushSync(() => deleteButton.click());
    expect(getInlineMathLatexes(editor)).toStrictEqual(["a^2"]);
  });

  it("closes the inline math popover safely when the target node is replaced or deleted remotely", async () => {
    const { editor, doc } = mountEditorView([
      {
        id: "p-replace",
        type: "paragraph",
        content: [
          "前 ",
          { type: "inlineMath", props: { latex: "a^2" } },
          " 中 ",
          { type: "inlineMath", props: { latex: "b^2" } },
          " 後",
        ],
      },
    ]);
    await waitForMath('span.bn-inline-math[data-latex="a^2"] math');
    await waitForMath('span.bn-inline-math[data-latex="b^2"] math');
    const peer = new Y.Doc();
    onTestFinished(() => peer.destroy());

    flushSync(() => getInlineMathTrigger(1).click());
    assert(container.querySelector(".bn-math-popover"), "Expected popover to open");

    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const paragraph = findFirstParagraphElement(peer);
    const targetIndex = findInlineMathElementIndex(paragraph, "b^2");
    assert(targetIndex >= 0, "Expected inlineMath b^2 in peer document");
    peer.transact(() => {
      paragraph.delete(targetIndex, 1);
      const replacement = new Y.XmlElement("inlineMath");
      replacement.setAttribute("latex", "z^2");
      paragraph.insert(targetIndex, [replacement]);
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), "remote");
    await expect.poll(() => container.querySelector(".bn-math-popover")).toBeNull();
    expect(getInlineMathLatexes(editor)).toStrictEqual(["a^2", "z^2"]);

    flushSync(() => getInlineMathTrigger(1).click());
    assert(
      container.querySelector(".bn-math-popover"),
      "Expected popover to reopen on replacement node",
    );
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const syncedParagraph = findFirstParagraphElement(peer);
    const replacementIndex = findInlineMathElementIndex(syncedParagraph, "z^2");
    assert(replacementIndex >= 0, "Expected replacement inlineMath z^2 in peer document");
    peer.transact(() => {
      syncedParagraph.delete(replacementIndex, 1);
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer), "remote");
    await expect.poll(() => container.querySelector(".bn-math-popover")).toBeNull();
    expect(getInlineMathLatexes(editor)).toStrictEqual(["a^2"]);
  });

  it("keeps a tall inline math popover within the viewport and above its anchor", async () => {
    mountEditorView([
      {
        id: "p-layout",
        type: "paragraph",
        content: ["前 ", { type: "inlineMath", props: { latex: "x^2" } }, " 後"],
      },
    ]);
    await waitForMath('span.bn-inline-math[data-latex="x^2"] math');
    container.style.paddingTop = `${Math.max(0, window.innerHeight - 160)}px`;
    const trigger = getInlineMathTrigger(0);
    expect(trigger.getBoundingClientRect().top).toBeGreaterThan(window.innerHeight - 200);
    flushSync(() => trigger.click());
    const input = container.querySelector<HTMLInputElement>(".bn-math-popover-input");
    assert(input, "Expected anchored popover input");

    flushSync(() => inputMath(input, "\\frac{1}{"));
    await expect
      .poll(() => container.querySelector<HTMLElement>(".bn-math-error")?.hidden)
      .toBe(false);

    const tallLatex = `\\begin{matrix} ${Array.from({ length: 20 }, (_, index) => index + 1).join(
      " \\\\ ",
    )} \\end{matrix}`;
    flushSync(() => inputMath(input, tallLatex));
    await expect.poll(getPopoverHeight).toBeGreaterThan(170);
    await expect
      .poll(() => getPopoverLayoutMetrics(trigger))
      .toStrictEqual({ withinViewport: true, aboveAnchor: true, primaryVisible: true });
  });
});
