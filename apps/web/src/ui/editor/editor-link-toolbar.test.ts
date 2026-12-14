import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import type * as BlockNoteReact from "@blocknote/react";
import { ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorLinkToolbar, handleEditorLinkClick } from "@/ui/editor/editor-link-toolbar.client";
import { requireValue } from "../../../../../tests/fixtures/required";

const mocks = vi.hoisted(() => ({
  report: vi.fn<(error: unknown) => void>(),
}));

vi.mock("@/application/vault.client", () => ({
  report: mocks.report,
}));

vi.mock("@blocknote/react", async (importOriginal) => {
  const actual = await importOriginal<typeof BlockNoteReact>();
  return {
    ...actual,
    usePortalElement: () => null,
    EditLinkButton: () => createElement("button", { type: "button" }, "Edit"),
    DeleteLinkButton: () => createElement("button", { type: "button" }, "Delete"),
  };
});

const preventDefault = (event: Event) => event.preventDefault();

let container: HTMLDivElement;
let root: Root;
let doc: Y.Doc;
let editor: ReturnType<typeof createTestEditor> | undefined;

function createTestEditor(target: Y.Doc) {
  return BlockNoteEditor.create(
    withCollaboration({
      collaboration: {
        fragment: target.getXmlFragment("body"),
        user: { name: "この端末", color: "#2563eb" },
      },
      schema: editorSchema,
      links: { onClick: handleEditorLinkClick },
    }),
  );
}

function renderToolbar(url: string) {
  flushSync(() =>
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(EditorLinkToolbar, {
          url,
          text: "リンク",
          range: { from: 0, to: 3 },
          setToolbarOpen: () => {},
          setToolbarPositionFrozen: () => {},
        }),
      ),
    ),
  );
}

beforeEach(() => {
  mocks.report.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  doc = new Y.Doc();
});

afterEach(() => {
  flushSync(() => root.unmount());
  editor?.unmount();
  editor = undefined;
  container.remove();
  doc.destroy();
  vi.restoreAllMocks();
});

it("renders external links with target=_blank and rel noopener noreferrer and opens synchronously on click in editable mode", async () => {
  editor = createTestEditor(doc);
  const editorHost = document.createElement("div");
  container.append(editorHost);
  editor.mount(editorHost);
  editor.replaceBlocks(editor.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: "https://example.org/guide",
          content: [{ type: "text", text: "外部ガイド", styles: {} }],
        },
      ],
    },
  ]);

  const anchor = requireValue(editorHost.querySelector<HTMLAnchorElement>("a[href]"));
  expect(anchor.getAttribute("target")).toBe("_blank");
  expect(anchor.getAttribute("rel")).toContain("noopener");
  expect(anchor.getAttribute("rel")).toContain("noreferrer");

  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  try {
    await userEvent.click(anchor);
  } finally {
    window.removeEventListener("veylo:flush", flushed);
  }

  expect(flushed).toHaveBeenCalledOnce();
  expect(openSpy).toHaveBeenCalledExactlyOnceWith(
    "https://example.org/guide",
    "_blank",
    "noopener,noreferrer",
  );
});

it("blocks unsafe link clicks without calling window.open", () => {
  const anchor = document.createElement("a");
  anchor.setAttribute("data-inline-content-type", "link");
  anchor.setAttribute("href", "javascript:alert(1)");
  container.append(anchor);

  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(event, "target", { value: anchor });

  expect(handleEditorLinkClick(event)).toBe(true);
  expect(openSpy).not.toHaveBeenCalled();
});

it("renders LinkToolbar open action as a standard anchor for external URLs and flushes edits on click", () => {
  renderToolbar("https://example.org/docs");

  const openLink = requireValue(
    container.querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]'),
  );
  expect(openLink.getAttribute("href")).toBe("https://example.org/docs");
  expect(openLink.getAttribute("target")).toBe("_blank");
  expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");

  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  container.addEventListener("click", preventDefault);
  try {
    openLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  } finally {
    container.removeEventListener("click", preventDefault);
    window.removeEventListener("veylo:flush", flushed);
  }
  expect(flushed).toHaveBeenCalledOnce();
});

it("omits target=_blank in LinkToolbar for in-app internal links so usePageLinks handles them", () => {
  const pageId = crypto.randomUUID();
  renderToolbar(`#page=${pageId}`);

  const openLink = requireValue(
    container.querySelector<HTMLAnchorElement>('a[aria-label="リンクを開く"]'),
  );
  expect(openLink.getAttribute("target")).toBeNull();
  expect(openLink.getAttribute("href")).toContain(`#page=${pageId}`);
});

it("disables open and copy controls in LinkToolbar for unsafe URLs", () => {
  renderToolbar("javascript:alert(1)");

  expect(container.querySelector("a")).toBeNull();
  const openBtn = requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="新しいタブでリンクを開く"]'),
  );
  const copyBtn = requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]'),
  );
  expect(openBtn.disabled).toBe(true);
  expect(copyBtn.disabled).toBe(true);
});

it("copies the link URL from LinkToolbar and reports clipboard failures", async () => {
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  renderToolbar("https://example.org/copy-target");

  const copyBtn = requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]'),
  );
  copyBtn.click();
  await expect.poll(() => writeText.mock.calls).toEqual([["https://example.org/copy-target"]]);
  await expect
    .poll(() => container.querySelector('button[aria-label="URLをコピーしました"]'))
    .not.toBeNull();

  const failure = new Error("clipboard denied");
  writeText.mockRejectedValueOnce(failure);
  renderToolbar("https://example.org/copy-fail");
  requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]'),
  ).click();
  await expect.poll(() => mocks.report.mock.calls).toEqual([[failure]]);
});
