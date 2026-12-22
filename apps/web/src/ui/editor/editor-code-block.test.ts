import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { codeHighlightExtension } from "@/ui/editor/code-highlight-plugin.client";
import { getEditorHistoryState } from "@/ui/editor/editor-block-actions.client";

let container: HTMLDivElement;
let activeEditor: typeof editorSchema.BlockNoteEditor | undefined;
let activeDoc: Y.Doc | undefined;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  vi.restoreAllMocks();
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
      extensions: [codeHighlightExtension],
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

async function waitForHighlight(name: string) {
  for (let i = 0; i < 40; i++) {
    const size = CSS.highlights.get(name)?.size ?? 0;
    if (size > 0) return size;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return 0;
}

describe("code block enhancements", () => {
  it("applies lazy syntax highlight decorations and wrap toggle without CRDT/Undo mutations", async () => {
    const { editor, doc } = mountEditor([
      {
        id: "code-1",
        type: "codeBlock",
        props: { language: "typescript" },
        content: "const answer = 42; // ok",
      },
    ]);

    let yUpdates = 0;
    const onUpdate = () => {
      yUpdates++;
    };
    doc.on("update", onUpdate);
    const historyBefore = getEditorHistoryState(editor);

    expect(await waitForHighlight("veylo-code-keyword")).toBeGreaterThan(0);
    expect(CSS.highlights.get("veylo-code-number")?.size ?? 0).toBeGreaterThan(0);
    expect(CSS.highlights.get("veylo-code-comment")?.size ?? 0).toBeGreaterThan(0);

    const wrapBtn = container.querySelector<HTMLButtonElement>(".bn-code-wrap-btn");
    const pre = container.querySelector<HTMLPreElement>(".bn-code-pre");
    expect(wrapBtn?.getAttribute("aria-pressed")).toBe("false");
    wrapBtn?.click();
    expect(wrapBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(pre?.getAttribute("data-code-wrap")).toBe("true");

    doc.off("update", onUpdate);
    expect(yUpdates).toBe(0);
    expect(getEditorHistoryState(editor)).toEqual(historyBefore);

    editor.unmount();
    activeEditor = undefined;
    expect(CSS.highlights.get("veylo-code-keyword")?.size ?? 0).toBe(0);
  });

  it("supports searchable language picking with IME guard and Markdown export", () => {
    const { editor } = mountEditor([
      {
        id: "code-2",
        type: "codeBlock",
        props: { language: "text" },
        content: "const x = 1;",
      },
    ]);

    const trigger = container.querySelector<HTMLButtonElement>(".bn-code-lang-trigger");
    expect(trigger?.textContent).toContain("プレーンテキスト");
    trigger?.click();

    const search = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
    expect(search).not.toBeNull();
    if (!search) return;

    search.value = "sql";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    search.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
    );
    expect(editor.getBlock("code-2")?.props).toMatchObject({ language: "text" });

    search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(editor.getBlock("code-2")?.props).toMatchObject({ language: "sql" });
    expect(trigger?.textContent).toContain("SQL");

    const markdown = editor.blocksToMarkdownLossy([editor.document[0]]);
    expect(markdown).toContain("```sql");
  });

  it("copies code text with aria-live feedback and locks picker while keeping wrap/copy in Viewer", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const { editor } = mountEditor([
      {
        id: "code-3",
        type: "codeBlock",
        props: { language: "javascript" },
        content: "console.log('hi');",
      },
    ]);

    editor.isEditable = false;
    await Promise.resolve();

    const trigger = container.querySelector<HTMLButtonElement>(".bn-code-lang-trigger");
    expect(trigger?.disabled).toBe(true);

    const wrapBtn = container.querySelector<HTMLButtonElement>(".bn-code-wrap-btn");
    expect(wrapBtn?.disabled).toBe(false);
    wrapBtn?.click();
    expect(container.querySelector(".bn-code-pre")?.getAttribute("data-code-wrap")).toBe("true");

    const copyBtn = container.querySelector<HTMLButtonElement>(".bn-code-copy-btn");
    expect(copyBtn?.disabled).toBe(false);
    copyBtn?.click();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(writeText).toHaveBeenCalledExactlyOnceWith("console.log('hi');");
    expect(copyBtn?.textContent).toContain("コピー済み");
    const status = document.querySelector('[role="status"][data-code-copy-status]');
    expect(status?.textContent).toBe("コードをコピーしました");
    expect(editor.domElement?.contains(status)).toBe(false);

    editor.unmount();
    activeEditor = undefined;
    expect(document.querySelector('[role="status"][data-code-copy-status]')).toBeNull();
  });

  it("normalizes alias and unknown persisted languages without throwing and handles clipboard failure", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    mountEditor([
      {
        id: "code-alias",
        type: "codeBlock",
        props: { language: "ts" },
        content: "const answer = 42;",
      },
      {
        id: "code-unknown",
        type: "codeBlock",
        props: { language: "elixir" },
        content: "IO.puts(:ok)",
      },
    ]);

    const triggers = container.querySelectorAll<HTMLButtonElement>(".bn-code-lang-trigger");
    expect(triggers[0]?.textContent).toContain("TypeScript");
    expect(triggers[1]?.textContent).toContain("プレーンテキスト");

    triggers[0]?.click();
    const search = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
    expect(search).not.toBeNull();
    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(true);

    triggers[0]?.click();
    const reopen = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
    if (!reopen) throw new Error("Missing language search input");
    reopen.value = "nonexistent-language-xyz";
    reopen.dispatchEvent(new Event("input", { bubbles: true }));
    expect(container.textContent).toContain("一致する言語がありません");
    reopen.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

    const copyBtn = container.querySelector<HTMLButtonElement>(".bn-code-copy-btn");
    copyBtn?.click();
    await expect
      .poll(() => document.querySelector('[role="status"][data-code-copy-status]')?.textContent)
      .toBe("コピーできませんでした");

    // Mouse option selection via Japanese alias, toggle close, and outside click dismissal
    triggers[1]?.click();
    const aliasSearch = container.querySelectorAll<HTMLInputElement>(".bn-code-lang-search")[1];
    aliasSearch.value = "タイプスクリプト";
    aliasSearch.dispatchEvent(new Event("input", { bubbles: true }));
    const option = container.querySelectorAll<HTMLElement>(".bn-code-lang-option")[0];
    option.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    option.click();
    expect(triggers[1]?.textContent).toContain("TypeScript");

    triggers[1]?.click();
    expect(container.querySelectorAll<HTMLElement>(".bn-code-lang-popover")[1]?.hidden).toBe(false);
    document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(container.querySelectorAll<HTMLElement>(".bn-code-lang-popover")[1]?.hidden).toBe(true);
    triggers[1]?.click();
    triggers[1]?.click();
    expect(container.querySelectorAll<HTMLElement>(".bn-code-lang-popover")[1]?.hidden).toBe(true);
  });
});
