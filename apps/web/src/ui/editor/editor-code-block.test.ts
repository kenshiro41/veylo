import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { normalizeCodeLanguage } from "@/application/pages/code-languages";
import { observeEditable } from "@/application/pages/editor-code-block.client";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { tokenizeCode } from "@/ui/editor/code-highlight-engine";
import {
  codeHighlightExtension,
  createCodeHighlightExtension,
} from "@/ui/editor/code-highlight-plugin.client";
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

  it("resets copy status after timeout, toggles wrap off, handles Enter/IME picker keys, and observes deferred editable host", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      mountEditor([
        {
          id: "code-wrap",
          type: "codeBlock",
          props: { language: "javascript" },
          content: "export const ok = true;",
        },
      ]);

      const wrapBtn = container.querySelector<HTMLButtonElement>(".bn-code-wrap-btn");
      const pre = container.querySelector<HTMLElement>(".bn-code-pre");
      wrapBtn?.click();
      expect(pre?.getAttribute("data-code-wrap")).toBe("true");
      wrapBtn?.click();
      expect(pre?.getAttribute("data-code-wrap")).toBeNull();
      expect(wrapBtn?.getAttribute("aria-pressed")).toBe("false");

      const copyBtn = container.querySelector<HTMLButtonElement>(".bn-code-copy-btn");
      copyBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      expect(copyBtn?.textContent).toContain("コピー済み");
      copyBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(2000);
      expect(copyBtn?.textContent).toContain("コピー");
      expect(copyBtn?.textContent).not.toContain("コピー済み");
      expect(document.querySelector('[role="status"][data-code-copy-status]')?.textContent).toBe(
        "",
      );

      // Picker Enter selects highlighted option; IME Enter does nothing; empty search Enter is a no-op
      const trigger = container.querySelector<HTMLButtonElement>(".bn-code-lang-trigger");
      trigger?.click();
      const search = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
      if (!search) throw new Error("Missing language search input");
      search.value = "python";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }),
      );
      expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(false);
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(trigger?.textContent).toContain("Python");

      trigger?.click();
      const emptySearch = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
      if (!emptySearch) throw new Error("Missing language search input");
      emptySearch.value = "zzz-no-such-lang";
      emptySearch.dispatchEvent(new Event("input", { bubbles: true }));
      emptySearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(false);
      emptySearch.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

      // observeEditable microtask fallback when host is detached initially
      const onChange = vi.fn();
      const detached = document.createElement("div");
      const stop = observeEditable({}, detached, onChange);
      await Promise.resolve();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles missing navigator.clipboard and suppresses live-region updates after unmount", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    try {
      Object.defineProperty(navigator, "clipboard", {
        value: undefined,
        configurable: true,
      });
      const { editor: noClipEditor } = mountEditor([
        {
          id: "code-noclip",
          type: "codeBlock",
          props: { language: "text" },
          content: "no clipboard",
        },
      ]);
      container.querySelector<HTMLButtonElement>(".bn-code-copy-btn")?.click();
      await expect
        .poll(() => document.querySelector('[role="status"][data-code-copy-status]')?.textContent)
        .toBe("コピーできませんでした");
      noClipEditor.unmount();
      activeEditor = undefined;

      const deferred = Promise.withResolvers<void>();
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: () => deferred.promise },
        configurable: true,
      });
      const { editor } = mountEditor([
        {
          id: "code-unmount",
          type: "codeBlock",
          props: { language: "text" },
          content: "pending copy",
        },
      ]);
      container.querySelector<HTMLButtonElement>(".bn-code-copy-btn")?.click();
      editor.unmount();
      activeEditor = undefined;
      deferred.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(document.querySelector('[role="status"][data-code-copy-status]')).toBeNull();
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      }
    }
  });

  it("covers Process IME guard, closing popover on readOnly switch, header mousedown, and highlight clearing", async () => {
    const { editor } = mountEditor([
      {
        id: "code-a",
        type: "codeBlock",
        props: { language: "typescript" },
        content: "const a = 1;",
      },
      {
        id: "code-b",
        type: "codeBlock",
        props: { language: "typescript" },
        content: "const b = 2;",
      },
    ]);
    expect(await waitForHighlight("veylo-code-keyword")).toBeGreaterThanOrEqual(2);

    const wrapBtn = container.querySelector<HTMLButtonElement>(".bn-code-wrap-btn");
    const copyBtn = container.querySelector<HTMLButtonElement>(".bn-code-copy-btn");
    const wrapDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    const copyDown = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    wrapBtn?.dispatchEvent(wrapDown);
    copyBtn?.dispatchEvent(copyDown);
    expect(wrapDown.defaultPrevented).toBe(true);
    expect(copyDown.defaultPrevented).toBe(true);

    // Process and keyCode=229 IME events leave popover open; setting readOnly closes open popover and disables trigger.
    const trigger = container.querySelector<HTMLButtonElement>(".bn-code-lang-trigger");
    const list = container.querySelector<HTMLUListElement>(".bn-code-lang-list");
    expect(trigger?.getAttribute("aria-controls")).toBe(list?.id);
    trigger?.click();
    const search = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
    expect(search?.getAttribute("role")).toBe("combobox");
    expect(search?.getAttribute("aria-autocomplete")).toBe("list");
    expect(search?.getAttribute("aria-controls")).toBe(list?.id);
    expect(search?.getAttribute("aria-expanded")).toBe("true");
    const initialActive = search?.getAttribute("aria-activedescendant");
    expect(initialActive).toBeTruthy();
    expect(list?.querySelector(`#${CSS.escape(initialActive ?? "")}`)).not.toBeNull();

    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    const nextActive = search?.getAttribute("aria-activedescendant");
    expect(nextActive).toBeTruthy();
    expect(nextActive).not.toBe(initialActive);
    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(search?.getAttribute("aria-activedescendant")).toBe(initialActive);

    search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", bubbles: true }));
    expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(false);
    const ime229Event = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: false,
      bubbles: true,
    });
    Object.defineProperty(ime229Event, "keyCode", { value: 229 });
    search?.dispatchEvent(ime229Event);
    expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(false);

    if (search) {
      search.value = "zzz-empty-query";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      expect(search.getAttribute("aria-activedescendant")).toBeNull();
      search.value = "sql";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      expect(search.getAttribute("aria-activedescendant")).toMatch(/-opt-sql$/);
    }

    editor.isEditable = false;
    await Promise.resolve();
    expect(container.querySelector<HTMLElement>(".bn-code-lang-popover")?.hidden).toBe(true);
    expect(search?.getAttribute("aria-expanded")).toBe("false");
    expect(search?.getAttribute("aria-activedescendant")).toBeNull();
    expect(trigger?.disabled).toBe(true);

    // Re-enable edit mode and downgrade both blocks to plain text -> highlights clear cleanly.
    editor.isEditable = true;
    await Promise.resolve();
    editor.updateBlock("code-a", { props: { language: "text" } });
    editor.updateBlock("code-b", { props: { language: "text" } });
    await expect.poll(() => CSS.highlights.get("veylo-code-keyword")?.size ?? 0).toBe(0);
  });

  it("replaces BlockNote native select with Veylo header and closes picker on outside focusout/composedPath", async () => {
    const { editor } = mountEditor([
      {
        id: "code-dom",
        type: "codeBlock",
        props: { language: "typescript" },
        content: "const domCheck = 1;",
      },
    ]);

    const blockEl = container.querySelector<HTMLElement>('[data-content-type="codeBlock"]');
    const pre = blockEl?.querySelector("pre.bn-code-pre");
    const header = pre?.previousElementSibling;
    expect(blockEl?.querySelector("select")).toBeNull();
    expect(header?.classList.contains("bn-code-header")).toBe(true);
    expect(header?.querySelector(".bn-code-lang-trigger")).not.toBeNull();

    const trigger = container.querySelector<HTMLButtonElement>(".bn-code-lang-trigger");
    const popover = container.querySelector<HTMLElement>(".bn-code-lang-popover");
    const search = container.querySelector<HTMLInputElement>(".bn-code-lang-search");
    const wrapper = container.querySelector<HTMLElement>(".bn-code-lang-wrapper");
    const option = container.querySelector<HTMLButtonElement>(".bn-code-lang-option");
    if (!trigger || !popover || !search || !wrapper) {
      throw new Error("Missing language picker elements");
    }

    // focusout moving to a sibling inside the wrapper keeps the popover open.
    trigger.click();
    expect(popover.hidden).toBe(false);
    const insideFocusOut = new FocusEvent("focusout", {
      bubbles: true,
      relatedTarget: option ?? trigger,
    });
    search.dispatchEvent(insideFocusOut);
    expect(popover.hidden).toBe(false);

    // focusout moving outside closes the popover on the next animation frame without pulling focus back to trigger.
    const external = document.createElement("button");
    document.body.appendChild(external);
    try {
      external.focus();
      search.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: external }));
      await expect.poll(() => popover.hidden).toBe(true);
      expect(document.activeElement).toBe(external);
    } finally {
      external.remove();
    }

    // focusout with relatedTarget: null allows an option click in the same turn to select the language.
    trigger.click();
    expect(popover.hidden).toBe(false);
    const pythonOption = Array.from(
      container.querySelectorAll<HTMLButtonElement>(".bn-code-lang-option"),
    ).find((el) => el.textContent === "Python");
    if (!pythonOption) throw new Error("Missing Python option");
    search.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    expect(popover.hidden).toBe(false);
    pythonOption.click();
    expect(popover.hidden).toBe(true);
    expect(blockEl?.getAttribute("data-language")).toBe("python");

    // Resetting language to "text" removes data-language attribute via update().
    editor.updateBlock("code-dom", { props: { language: "text" } });
    await expect.poll(() => blockEl?.getAttribute("data-language")).toBeNull();

    // focusout with relatedTarget: null keeps the popover open if activeElement remains inside wrapper.
    trigger.click();
    expect(popover.hidden).toBe(false);
    search.focus();
    search.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    expect(popover.hidden).toBe(false);
    trigger.click();
    expect(popover.hidden).toBe(true);

    // Popover flips upward and clamps max-height when near the bottom of the viewport.
    const rectSpy = vi
      .spyOn(trigger, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(16, window.innerHeight - 40, 120, 32));
    try {
      trigger.click();
      expect(popover.hidden).toBe(false);
      expect(popover.getAttribute("data-placement")).toBe("top");
      const maxHeight = Number.parseInt(
        popover.style.getPropertyValue("--bn-code-lang-popover-max-height"),
        10,
      );
      expect(maxHeight).toBeGreaterThanOrEqual(120);
      expect(maxHeight).toBeLessThanOrEqual(260);
    } finally {
      rectSpy.mockRestore();
    }

    // Outside pointerdown detected via composedPath() closes the popover.
    expect(popover.hidden).toBe(false);
    const outsideDown = new PointerEvent("pointerdown", { bubbles: true });
    document.body.dispatchEvent(outsideDown);
    expect(popover.hidden).toBe(true);
  });

  it("normalizes katakana, hiragana, and NFKC code language aliases", () => {
    expect(normalizeCodeLanguage("パイソン")).toBe("python");
    expect(normalizeCodeLanguage("ぱいそん")).toBe("python");
    expect(normalizeCodeLanguage("タイプスクリプト")).toBe("typescript");
    expect(normalizeCodeLanguage("たいぷすくりぷと")).toBe("typescript");
    expect(normalizeCodeLanguage("マークダウン")).toBe("markdown");
    expect(normalizeCodeLanguage("まーくだうん")).toBe("markdown");
    expect(normalizeCodeLanguage("テキスト")).toBe("text");
    expect(normalizeCodeLanguage("ＴｙｐｅＳｃｒｉｐｔ")).toBe("typescript");
    expect(normalizeCodeLanguage("unknown-lang")).toBe("text");
    expect(normalizeCodeLanguage(null)).toBe("text");
  });

  it("reports tokenizer load failures, enforces retry cooldown, and shares in-flight loads across editors", async () => {
    const loadError = new Error("chunk fetch failed");
    const reportError = vi.fn();
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const loadTokenizer = vi
      .fn<() => Promise<{ tokenizeCode: typeof tokenizeCode }>>()
      .mockRejectedValueOnce(loadError)
      .mockResolvedValueOnce({ tokenizeCode });

    const ext = createCodeHighlightExtension({
      loadTokenizer,
      reportError,
      retryCooldownMs: 5_000,
    });

    const mountWithExt = (host: HTMLElement, text: string) => {
      const doc = new Y.Doc();
      const editor = BlockNoteEditor.create(
        withCollaboration({
          schema: editorSchema,
          extensions: [ext],
          collaboration: {
            fragment: doc.getXmlFragment("body"),
            user: { name: "tester", color: "#2563eb" },
          },
        }),
      );
      editor.mount(host);
      editor.replaceBlocks(editor.document, [
        { id: "code-retry", type: "codeBlock", props: { language: "typescript" }, content: text },
      ]);
      return { editor, doc };
    };

    const hostA = document.createElement("div");
    const hostB = document.createElement("div");
    document.body.append(hostA, hostB);
    const a = mountWithExt(hostA, "const first = 1;");
    try {
      await expect.poll(() => reportError.mock.calls.length).toBe(1);
      expect(reportError).toHaveBeenCalledWith(loadError, {
        category: "runtime",
        operation: "app_action",
        screen: "workspace",
        handled: true,
      });
      expect(loadTokenizer).toHaveBeenCalledTimes(1);

      // Immediate edit during cooldown must not retry.
      a.editor.updateBlock("code-retry", { content: "const stillCooling = 2;" });
      await Promise.resolve();
      await Promise.resolve();
      expect(loadTokenizer).toHaveBeenCalledTimes(1);

      // After cooldown elapses, two concurrent editors share one loader request.
      now += 5_001;
      const b = mountWithExt(hostB, "const second = 3;");
      try {
        a.editor.updateBlock("code-retry", { content: "const retried = 4;" });
        await expect.poll(() => CSS.highlights.get("veylo-code-keyword")?.size ?? 0).toBe(2);
        expect(loadTokenizer).toHaveBeenCalledTimes(2);
      } finally {
        b.editor.unmount();
        b.doc.destroy();
      }
    } finally {
      a.editor.unmount();
      a.doc.destroy();
      hostA.remove();
      hostB.remove();
    }
  });

  it("resets copy button label and icon immediately when a retry fails after success", async () => {
    mountEditor([
      {
        id: "code-copy-retry",
        type: "codeBlock",
        props: { language: "typescript" },
        content: "const copyMe = true;",
      },
    ]);
    const copyBtn = container.querySelector<HTMLButtonElement>(".bn-code-copy-btn");
    if (!copyBtn) throw new Error("Missing copy button");

    const clipboard = navigator.clipboard;
    const writeSpy = vi
      .spyOn(clipboard, "writeText")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("clipboard denied"));
    try {
      copyBtn.click();
      await expect.poll(() => copyBtn.textContent).toBe("コピー済み");
      copyBtn.click();
      await expect.poll(() => copyBtn.textContent).toBe("コピー");
      await expect
        .poll(() =>
          Array.from(document.querySelectorAll('[role="status"]'))
            .map((el) => el.textContent)
            .join(" "),
        )
        .toContain("コピーできませんでした");
      expect(writeSpy).toHaveBeenCalledTimes(2);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it("tracks CSS block nesting depth so outer and sibling properties remain tokenized", () => {
    const mediaCss = "@media (min-width: 600px) { .a { color: red; } .b { margin: 0; } }";
    const mediaTokens = tokenizeCode(mediaCss, "css");
    const mediaProps = mediaTokens
      .filter((t) => t.type === "property")
      .map((t) => mediaCss.slice(t.from, t.to));
    expect(mediaProps).toContain("color");
    expect(mediaProps).toContain("margin");

    const nestedCss = ".parent { .child { color: red; } margin: 0; }";
    const nestedTokens = tokenizeCode(nestedCss, "css");
    const nestedProps = nestedTokens
      .filter((t) => t.type === "property")
      .map((t) => nestedCss.slice(t.from, t.to));
    expect(nestedProps).toContain("color");
    expect(nestedProps).toContain("margin");
  });
});
