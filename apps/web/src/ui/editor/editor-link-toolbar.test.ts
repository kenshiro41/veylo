import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import type * as BlockNoteReact from "@blocknote/react";
import { BlockNoteViewRaw, ComponentsContext } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import * as Y from "yjs";
import { editorSchema } from "@/ui/editor/checklist-accessibility.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import {
  EditorLinkToolbar,
  handleEditorLinkClick,
  ReadOnlyLinkToolbarController,
} from "@/ui/editor/editor-link-toolbar.client";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import { createItem, type Item } from "@veylo/core";
import { requireValue } from "../../../../../tests/fixtures/required";

const mocks = vi.hoisted(() => ({
  state: { items: [] as Item[], selected: null },
  report: vi.fn<(error: unknown) => void>(),
  attachment: vi.fn<(ref: string) => Promise<string>>(),
  push: vi.fn<(path: string) => void>(),
}));

vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ history: { push: mocks.push } }) }));
vi.mock("@/application/vault.client", () => ({
  useVault: { getState: () => mocks.state },
  attachmentUrl: mocks.attachment,
  releaseAttachmentUrl: (url: string) => URL.revokeObjectURL(url),
  report: mocks.report,
}));

vi.mock("@blocknote/react", async (importOriginal) => {
  const actual = await importOriginal<typeof BlockNoteReact>();
  return {
    ...actual,
    EditLinkButton: () => createElement("button", { type: "button" }, "Edit"),
    DeleteLinkButton: () => createElement("button", { type: "button" }, "Delete"),
  };
});

const EditorView = BlockNoteViewRaw<
  typeof editorSchema.blockSchema,
  typeof editorSchema.inlineContentSchema,
  typeof editorSchema.styleSchema
>;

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

function MountedEditorHost({
  instance,
  readOnly,
  choose,
}: {
  instance: ReturnType<typeof createTestEditor>;
  readOnly: boolean;
  choose: (item: Item) => void;
}) {
  const followLink = usePageLinks(choose);
  return createElement(
    "main",
    { onClickCapture: followLink },
    createElement(
      ComponentsContext.Provider,
      { value: editorComponents },
      createElement(
        EditorView,
        {
          editor: instance,
          editable: !readOnly,
          sideMenu: false,
          formattingToolbar: false,
          slashMenu: false,
          linkToolbar: false,
          filePanel: false,
          tableHandles: false,
          emojiPicker: false,
        },
        readOnly ? createElement(ReadOnlyLinkToolbarController) : null,
      ),
    ),
  );
}

function renderStandaloneToolbar(instance: ReturnType<typeof createTestEditor>, url: string) {
  flushSync(() =>
    root.render(
      createElement(
        ComponentsContext.Provider,
        { value: editorComponents },
        createElement(
          EditorView,
          {
            editor: instance,
            editable: true,
            sideMenu: false,
            formattingToolbar: false,
            slashMenu: false,
            linkToolbar: false,
            filePanel: false,
            tableHandles: false,
            emojiPicker: false,
          },
          createElement(EditorLinkToolbar, {
            url,
            text: "リンク",
            range: { from: 0, to: 3 },
            setToolbarOpen: () => {},
            setToolbarPositionFrozen: () => {},
          }),
        ),
      ),
    ),
  );
}

beforeEach(() => {
  mocks.state.items = [createItem()];
  mocks.report.mockReset();
  mocks.attachment.mockReset();
  mocks.push.mockReset();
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

it("integrates usePageLinks capture and editable BlockNote for external, internal page, and attachment links", async () => {
  const instance = createTestEditor(doc);
  editor = instance;
  const choose = vi.fn();
  const pageItem = mocks.state.items[0];
  const fileId = crypto.randomUUID();
  const blobUrl = URL.createObjectURL(new Blob(["attachment"]));
  mocks.attachment.mockResolvedValue(blobUrl);

  flushSync(() =>
    root.render(createElement(MountedEditorHost, { instance, readOnly: false, choose })),
  );
  instance.replaceBlocks(instance.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: "https://example.org/guide",
          content: [{ type: "text", text: "外部ガイド", styles: {} }],
        },
        { type: "text", text: " ", styles: {} },
        {
          type: "link",
          href: `#page=${pageItem.id}`,
          content: [{ type: "text", text: "内部ページ", styles: {} }],
        },
        { type: "text", text: " ", styles: {} },
        {
          type: "link",
          href: `#file=${fileId}`,
          content: [{ type: "text", text: "添付ファイル", styles: {} }],
        },
      ],
    },
  ]);

  const [externalAnchor, pageAnchor, fileAnchor] = Array.from(
    container.querySelectorAll<HTMLAnchorElement>("a[href]"),
  );
  expect(externalAnchor.getAttribute("target")).toBe("_blank");
  expect(externalAnchor.getAttribute("rel")).toContain("noopener");
  expect(externalAnchor.getAttribute("rel")).toContain("noreferrer");

  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  try {
    await userEvent.click(externalAnchor);
  } finally {
    window.removeEventListener("veylo:flush", flushed);
  }
  expect(flushed).toHaveBeenCalled();
  expect(openSpy).toHaveBeenCalledExactlyOnceWith(
    "https://example.org/guide",
    "_blank",
    "noopener,noreferrer",
  );

  openSpy.mockClear();
  await userEvent.click(pageAnchor);
  expect(choose).toHaveBeenCalledExactlyOnceWith(pageItem);
  expect(openSpy).not.toHaveBeenCalled();

  const downloadClick = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  await userEvent.click(fileAnchor);
  await expect.poll(() => downloadClick.mock.calls.length).toBe(1);
  expect(openSpy).not.toHaveBeenCalled();
});

it("preserves new-tab navigation for absolute and relative workspace page links in editable BlockNote", async () => {
  const instance = createTestEditor(doc);
  editor = instance;
  const choose = vi.fn();
  const wsId = crypto.randomUUID();
  const pageId = crypto.randomUUID();
  const relativePath = `/${wsId}/pages/${pageId}`;
  const absoluteUrl = `${window.location.origin}${relativePath}`;

  flushSync(() =>
    root.render(createElement(MountedEditorHost, { instance, readOnly: false, choose })),
  );
  instance.replaceBlocks(instance.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: absoluteUrl,
          content: [{ type: "text", text: "絶対ページURL", styles: {} }],
        },
        { type: "text", text: " ", styles: {} },
        {
          type: "link",
          href: relativePath,
          content: [{ type: "text", text: "相対ページURL", styles: {} }],
        },
      ],
    },
  ]);

  const [absAnchor, relAnchor] = Array.from(
    container.querySelectorAll<HTMLAnchorElement>("a[href]"),
  );
  expect(absAnchor.getAttribute("target")).toBe("_blank");
  expect(relAnchor.getAttribute("target")).toBe("_blank");

  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  try {
    // Plain clicks on BlockNote's target=_blank workspace links must still open in a new tab.
    await userEvent.click(absAnchor);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(absoluteUrl, "_blank", "noopener,noreferrer");

    openSpy.mockClear();
    await userEvent.click(relAnchor);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(absoluteUrl, "_blank", "noopener,noreferrer");

    // Modifier clicks fire real mousedown+click and open in a new tab without router.history.push.
    openSpy.mockClear();
    await userEvent.click(absAnchor, { modifiers: ["Control"] });
    expect(mocks.push).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(absoluteUrl, "_blank", "noopener,noreferrer");

    // When target="_blank" is absent, plain click routes in-app without duplicate window.open,
    // while modifier click still opens in a new tab.
    openSpy.mockClear();
    vi.spyOn(relAnchor, "target", "get").mockReturnValue("");
    await userEvent.click(relAnchor);
    expect(mocks.push).toHaveBeenCalledExactlyOnceWith(relativePath);
    expect(openSpy).not.toHaveBeenCalled();

    mocks.push.mockClear();
    await userEvent.click(document.body);
    await userEvent.click(relAnchor, { modifiers: ["Meta"] });
    expect(mocks.push).not.toHaveBeenCalled();
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(absoluteUrl, "_blank", "noopener,noreferrer");
  } finally {
    window.removeEventListener("veylo:flush", flushed);
  }
  expect(flushed).toHaveBeenCalled();
});

it("lets native anchor navigation run in read-only mode and exposes read-only open/copy toolbar without edit controls", async () => {
  const instance = createTestEditor(doc);
  editor = instance;
  const choose = vi.fn();
  flushSync(() =>
    root.render(createElement(MountedEditorHost, { instance, readOnly: true, choose })),
  );
  instance.replaceBlocks(instance.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: "https://example.org/readonly",
          content: [{ type: "text", text: "閲覧専用リンク", styles: {} }],
        },
      ],
    },
  ]);

  const anchor = requireValue(container.querySelector<HTMLAnchorElement>("a[href]"));
  expect(anchor.getAttribute("target")).toBe("_blank");
  expect(anchor.getAttribute("rel")).toContain("noopener");
  expect(anchor.getAttribute("rel")).toContain("noreferrer");

  const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  const flushed = vi.fn();
  let preventedBeforeBubble: boolean | undefined;
  const stopNavigation = (event: Event) => {
    preventedBeforeBubble = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("veylo:flush", flushed);
  container.addEventListener("click", stopNavigation);
  try {
    await userEvent.click(anchor);
  } finally {
    container.removeEventListener("click", stopNavigation);
    window.removeEventListener("veylo:flush", flushed);
  }
  expect(preventedBeforeBubble).toBe(false);
  expect(flushed).toHaveBeenCalledTimes(1);
  expect(openSpy).not.toHaveBeenCalled();

  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));

  const copyBtn = await vi.waitFor(() =>
    requireValue(container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]')),
  );
  const openAnchor = requireValue(
    container.querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]'),
  );
  expect(openAnchor.getAttribute("href")).toBe("https://example.org/readonly");
  expect(openAnchor.getAttribute("target")).toBe("_blank");
  expect(openAnchor.getAttribute("rel")).toBe("noopener noreferrer");
  expect(container.textContent).not.toContain("Edit");
  expect(container.textContent).not.toContain("Delete");

  copyBtn.click();
  await expect.poll(() => writeText.mock.calls).toEqual([["https://example.org/readonly"]]);
  await expect
    .poll(() => container.querySelector('button[aria-label="URLをコピーしました"]'))
    .not.toBeNull();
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

it("renders LinkToolbar open action as a standard anchor without preventing default and flushes edits", () => {
  const instance = createTestEditor(doc);
  editor = instance;
  renderStandaloneToolbar(instance, "https://example.org/docs");

  const openLink = requireValue(
    container.querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]'),
  );
  expect(openLink.getAttribute("href")).toBe("https://example.org/docs");
  expect(openLink.getAttribute("target")).toBe("_blank");
  expect(openLink.getAttribute("rel")).toBe("noopener noreferrer");

  const flushed = vi.fn();
  let preventedBeforeBubble: boolean | undefined;
  const stopNavigation = (event: Event) => {
    preventedBeforeBubble = event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("veylo:flush", flushed);
  container.addEventListener("click", stopNavigation);
  try {
    openLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  } finally {
    container.removeEventListener("click", stopNavigation);
    window.removeEventListener("veylo:flush", flushed);
  }
  expect(preventedBeforeBubble).toBe(false);
  expect(flushed).toHaveBeenCalledTimes(1);
});

it("omits target=_blank in LinkToolbar for in-app internal links and disables unsafe URLs", () => {
  const instance = createTestEditor(doc);
  editor = instance;
  const pageId = crypto.randomUUID();
  renderStandaloneToolbar(instance, `#page=${pageId}`);

  const openLink = requireValue(
    container.querySelector<HTMLAnchorElement>('a[aria-label="リンクを開く"]'),
  );
  expect(openLink.getAttribute("target")).toBeNull();
  expect(openLink.getAttribute("href")).toContain(`#page=${pageId}`);

  renderStandaloneToolbar(instance, "javascript:alert(1)");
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
  const instance = createTestEditor(doc);
  editor = instance;
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  renderStandaloneToolbar(instance, "https://example.org/copy-target");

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
  renderStandaloneToolbar(instance, "https://example.org/copy-fail");
  requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]'),
  ).click();
  await expect.poll(() => mocks.report.mock.calls).toEqual([[failure]]);
});

it("invalidates read-only toolbar when moving to an unsafe link or when remote sync updates or deletes the active link", async () => {
  const instance = createTestEditor(doc);
  editor = instance;
  const choose = vi.fn();
  flushSync(() =>
    root.render(createElement(MountedEditorHost, { instance, readOnly: true, choose })),
  );
  instance.replaceBlocks(instance.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: "https://example.org/safe-a",
          content: [{ type: "text", text: "安全リンクA", styles: {} }],
        },
      ],
    },
  ]);

  const safeAnchor = requireValue(container.querySelector<HTMLAnchorElement>("a[href]"));
  await userEvent.unhover(safeAnchor);
  await userEvent.hover(safeAnchor);
  await vi.waitFor(() =>
    expect(
      container
        .querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]')
        ?.getAttribute("href"),
    ).toBe("https://example.org/safe-a"),
  );

  // Moving directly from safe link A to an unsafe link B must immediately discard A.
  const unsafeAnchor = document.createElement("a");
  unsafeAnchor.setAttribute("data-inline-content-type", "link");
  unsafeAnchor.setAttribute("href", "javascript:alert(1)");
  unsafeAnchor.textContent = "危険リンクB";
  requireValue(safeAnchor.parentElement).append(unsafeAnchor);

  safeAnchor.dispatchEvent(
    new MouseEvent("mouseout", { bubbles: true, relatedTarget: unsafeAnchor }),
  );
  unsafeAnchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  await expect.poll(() => container.querySelector('button[aria-label="URLをコピー"]')).toBeNull();
  unsafeAnchor.remove();

  // Re-hover safe link A, then update its href in place and verify toolbar tracks the new URL.
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const liveSafeAnchor = requireValue(
    container.querySelector<HTMLAnchorElement>('a[href="https://example.org/safe-a"]'),
  );
  liveSafeAnchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  await vi.waitFor(() =>
    expect(
      container
        .querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]')
        ?.getAttribute("href"),
    ).toBe("https://example.org/safe-a"),
  );

  liveSafeAnchor.setAttribute("href", "https://example.org/updated-a");
  await expect
    .poll(() =>
      container
        .querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]')
        ?.getAttribute("href"),
    )
    .toBe("https://example.org/updated-a");
  requireValue(
    container.querySelector<HTMLButtonElement>('button[aria-label="URLをコピー"]'),
  ).click();
  await expect.poll(() => writeText.mock.calls).toEqual([["https://example.org/updated-a"]]);

  // Changing href to an unsafe scheme must immediately dismiss the toolbar.
  liveSafeAnchor.setAttribute("href", "javascript:alert(1)");
  await expect.poll(() => container.querySelector('button[aria-label="URLをコピー"]')).toBeNull();

  // Remote Yjs sync deleting the link block must also immediately dismiss the toolbar.
  instance.replaceBlocks(instance.document, [
    {
      type: "paragraph",
      content: [
        {
          type: "link",
          href: "https://example.org/before-remote-delete",
          content: [{ type: "text", text: "同期削除対象", styles: {} }],
        },
      ],
    },
  ]);
  const syncedAnchor = requireValue(
    container.querySelector<HTMLAnchorElement>(
      'a[href="https://example.org/before-remote-delete"]',
    ),
  );
  syncedAnchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
  await vi.waitFor(() =>
    expect(
      container
        .querySelector<HTMLAnchorElement>('a[aria-label="新しいタブでリンクを開く"]')
        ?.getAttribute("href"),
    ).toBe("https://example.org/before-remote-delete"),
  );

  const peer = new Y.Doc();
  try {
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
    const fragment = peer.getXmlFragment("body");
    peer.transact(() => fragment.delete(0, fragment.length));
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  } finally {
    peer.destroy();
  }

  await expect.poll(() => container.querySelector('button[aria-label="URLをコピー"]')).toBeNull();
});
