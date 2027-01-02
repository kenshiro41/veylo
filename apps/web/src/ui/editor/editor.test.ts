const render = (dark: boolean, readOnly = false) =>
  flushSync(() =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(Editor, { key: item.id, item, dark, readOnly }),
      ),
    ),
  );
import { createContext, createElement, StrictMode, Suspense } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import Editor from "@/ui/editor/editor.client";
import { createItem } from "@veylo/core";
const lifecycle = vi.hoisted(() => {
  const onChange = vi.fn((_change: () => void, _includeRemote: boolean) => () => {});
  const state: { phase: "open" | "locked" } = { phase: "open" };
  return {
    state,
    page: vi.fn<() => PageDocument>(),
    onChange,
    editor: { onChange, document: [] },
    nextEditor: {
      onChange: vi.fn((_change: () => void, _includeRemote: boolean) => () => {}),
      document: [],
    },
    nextDoc: undefined as Y.Doc | undefined,
    markPageDirty: vi.fn<(id: string) => void>(),
    saveEditorBody: vi.fn<(id: string, doc: Y.Doc) => Promise<void>>(),
    report: vi.fn<(error: unknown) => void>(),
    attachmentUrl: vi.fn(async (value: string) => `blob:${value}`),
    resolveFileUrl: undefined as ((value: string) => Promise<string>) | undefined,
    suspend: false,
  };
});
vi.mock("@/application/vault.client", () => ({
  attachmentUrl: lifecycle.attachmentUrl,
  inspectAttachment: vi.fn(),
  attachmentPdfUrl: vi.fn(),
  releaseAttachmentUrl: (url: string) => URL.revokeObjectURL(url),
  pageDocument: lifecycle.page,
  activatePageAwareness: () => () => {},
  pageAwareness: (page: PageDocument) => new Awareness(page.doc),
  pickCollaboratorColor: () => "#1d4ed8",
  markPageDirty: lifecycle.markPageDirty,
  saveEditorBody: lifecycle.saveEditorBody,
  report: lifecycle.report,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : "処理に失敗しました"),
  useVault: Object.assign(
    (select: (state: { session: null; phase: "open" | "locked" }) => unknown) =>
      select({ session: null, phase: lifecycle.state.phase }),
    { getState: () => ({ phase: lifecycle.state.phase }) },
  ),
}));
vi.mock("@blocknote/react", () => ({
  BasicTextStyleButton: () => null,
  BlockNoteViewRaw: ({ editable }: { editable: boolean }) =>
    createElement("div", { contentEditable: editable }),
  BlockPopover: () => null,
  BlockTypeSelect: () => null,
  ColorStyleButton: () => null,
  ComponentsContext: createContext(undefined),
  CreateLinkButton: () => null,
  DeleteLinkButton: () => null,
  DesktopFormattingToolbarController: () => null,
  EditLinkButton: () => null,
  DragHandleMenu: () => null,
  EmojiPickerController: () => null,
  ExtendButton: () => null,
  FileCaptionButton: () => null,
  FileDeleteButton: () => null,
  FileDownloadButton: () => null,
  FilePanelController: () => null,
  FileRenameButton: () => null,
  FileReplaceButton: () => null,
  FormattingToolbar: () => null,
  FormattingToolbarController: () => null,
  LinkToolbarController: () => null,
  MobileFormattingToolbarController: () => null,
  NestBlockButton: () => null,
  SideMenu: () => null,
  SideMenuController: () => null,
  SuggestionMenuController: () => null,
  TableCellButton: () => null,
  TableHandle: () => null,
  TableHandlesController: () => null,
  TextAlignButton: () => null,
  UIModeContext: createContext("desktop"),
  UnnestBlockButton: () => null,
  getFormattingToolbarItems: () => [],
  preventFocusOnTap: () => {},
  useBlockNoteEditor: () => lifecycle.editor,
  useComponentsContext: () => undefined,
  useCreateBlockNote: (
    options?: { resolveFileUrl?: (value: string) => Promise<string> },
    deps?: readonly unknown[],
  ) => {
    if (lifecycle.suspend) throw new Promise<void>(() => {});
    lifecycle.resolveFileUrl = options?.resolveFileUrl;
    return deps?.[0] === lifecycle.nextDoc && lifecycle.nextDoc
      ? lifecycle.nextEditor
      : lifecycle.editor;
  },
  useEditorDOMElement: () => null,
  useEditorFocus: () => false,
  useEditorState: () => undefined,
  useExtension: () => ({}),
  useExtensionState: () => undefined,
  usePortalElement: () => null,
  useUIMode: () => "desktop",
  useVirtualKeyboard: () => false,
}));
vi.mock("@blocknote/ariakit", () => ({
  components: {
    FormattingToolbar: {},
    LinkToolbar: {},
    FilePanel: {},
    SuggestionMenu: {},
    Generic: { Toolbar: {}, Form: {}, Menu: {} },
  },
}));
let root: Root;
let container: HTMLDivElement;
let page: PageDocument;
const item = createItem();
beforeEach(() => {
  page = { doc: new Y.Doc(), id: item.id, base: item.id };
  lifecycle.page.mockReturnValue(page);
  lifecycle.suspend = false;
  lifecycle.onChange.mockClear();
  lifecycle.nextEditor.onChange.mockClear();
  lifecycle.nextDoc = undefined;
  lifecycle.markPageDirty.mockClear();
  lifecycle.saveEditorBody.mockReset().mockResolvedValue(undefined);
  lifecycle.report.mockClear();
  lifecycle.state.phase = "open";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  vi.useRealTimers();
  container.remove();
  page.doc.destroy();
});
it("leaves the shared document unchanged when rendering suspends before commit", () => {
  lifecycle.suspend = true;
  flushSync(() =>
    root.render(
      createElement(
        Suspense,
        { fallback: "Loading editor" },
        createElement(Editor, { item, dark: false, readOnly: false }),
      ),
    ),
  );
  expect(container.textContent).toBe("Loading editor");
  expect(page.doc.getMap("page").has("richText")).toBe(false);
});
it("prepares the document once across Strict Mode effects and theme renders", () => {
  const updated = vi.fn();
  page.doc.on("update", updated);
  render(false);
  expect(page.doc.getMap("page").get("richText")).toBe(true);
  expect(updated).toHaveBeenCalledTimes(1);
  render(true);
  expect(updated).toHaveBeenCalledTimes(1);
  flushSync(() => root.render(null));
});
it("renders a viewer's document without installing an edit listener", () => {
  render(false, true);
  expect(container.querySelector('[contenteditable="false"]')).not.toBeNull();
  expect(lifecycle.onChange).not.toHaveBeenCalled();
});
it("preserves resolved attachment blob URLs across readOnly toggles and revokes them on unmount", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  render(false, false);
  const url = await lifecycle.resolveFileUrl?.("veylo-file:asset-1");
  expect(url).toBe("blob:veylo-file:asset-1");
  render(false, true);
  render(false, false);
  expect(revoke).not.toHaveBeenCalled();
  flushSync(() => root.render(null));
  expect(revoke).toHaveBeenCalledWith("blob:veylo-file:asset-1");
  revoke.mockRestore();
});

it("debounces typing for 450 ms and saves continuous edits after two seconds", async () => {
  vi.useFakeTimers();
  render(false);
  const change = lifecycle.onChange.mock.calls.at(-1)?.[0];
  change?.();
  await Promise.resolve();
  vi.advanceTimersByTime(400);
  change?.();
  vi.advanceTimersByTime(449);
  expect(lifecycle.saveEditorBody).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(lifecycle.saveEditorBody).toHaveBeenCalledExactlyOnceWith(item.id, page.doc);

  for (let i = 0; i < 5; i++) {
    change?.();
    vi.advanceTimersByTime(399);
    expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
  }
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(2000);
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
});

it("holds pre-edit IME and flushes on commit or hide", async () => {
  vi.useFakeTimers();
  render(false);
  const change = lifecycle.onChange.mock.calls.at(-1)?.[0];
  // Hold uncommitted IME updates across batch intervals until compositionend flushes after ProseMirror's microtask.
  document.dispatchEvent(new CompositionEvent("compositionstart"));
  change?.();
  await Promise.resolve();
  vi.advanceTimersByTime(2500);
  change?.();
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(0);
  document.dispatchEvent(new CompositionEvent("compositionend"));
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(0);
  await Promise.resolve();
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(1);

  // Flush synchronously if backgrounded mid-composition on mobile without compositionend.
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    document.dispatchEvent(new CompositionEvent("compositionstart"));
    change?.();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
  } finally {
    hidden.mockRestore();
  }

  change?.();
  flushSync(() => root.render(null));
  await Promise.resolve();
  vi.advanceTimersByTime(450);
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(3);
});

it("flushes before readOnly changes and does not save again without an edit", () => {
  vi.useFakeTimers();
  render(false);
  lifecycle.onChange.mock.calls.at(-1)?.[0]();
  render(false, true);
  expect(lifecycle.saveEditorBody).toHaveBeenCalledExactlyOnceWith(item.id, page.doc);
  window.dispatchEvent(new Event("veylo:flush"));
  window.dispatchEvent(new Event("pagehide"));
  vi.advanceTimersByTime(450);
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(1);
});

it("leaves submitted failures to the vault and does not resubmit after a later successful edit", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  lifecycle.saveEditorBody.mockReturnValueOnce(pending.promise);
  render(false);
  const change = lifecycle.onChange.mock.calls.at(-1)?.[0];
  change?.();
  window.dispatchEvent(new Event("veylo:flush"));
  change?.();
  window.dispatchEvent(new Event("veylo:flush"));
  pending.reject(new Error("older save failed"));
  await Promise.resolve();
  window.dispatchEvent(new Event("veylo:flush"));
  expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
  expect(lifecycle.report).not.toHaveBeenCalled();
});

it("does not flush a dirty editor while the vault is locked", () => {
  vi.useFakeTimers();
  render(false);
  lifecycle.onChange.mock.calls.at(-1)?.[0]();
  lifecycle.state.phase = "locked";
  window.dispatchEvent(new Event("veylo:flush"));
  vi.advanceTimersByTime(450);
  expect(lifecycle.saveEditorBody).not.toHaveBeenCalled();
});

it("revokes attachment URLs resolved after the editor has unmounted", async () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const pending = Promise.withResolvers<string>();
    lifecycle.attachmentUrl.mockReturnValueOnce(pending.promise);
    render(false);
    const url = lifecycle.resolveFileUrl?.("veylo-file:late");
    flushSync(() => root.render(null));
    pending.resolve("blob:late");
    expect(await url).toBe("blob:late");
    expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:late");
  } finally {
    revoke.mockRestore();
  }
});

it("does not carry a late save failure into a different page", async () => {
  vi.useFakeTimers();
  const pending = Promise.withResolvers<void>();
  lifecycle.saveEditorBody.mockReturnValueOnce(pending.promise);
  render(false);
  lifecycle.onChange.mock.calls.at(-1)?.[0]();
  window.dispatchEvent(new Event("veylo:flush"));

  const next = createItem();
  const nextPage = { doc: new Y.Doc(), id: next.id, base: next.id };
  try {
    lifecycle.page.mockReturnValue(nextPage);
    lifecycle.nextDoc = nextPage.doc;
    flushSync(() =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(Editor, { key: next.id, item: next, dark: false, readOnly: false }),
        ),
      ),
    );
    pending.reject(new Error("previous page save failed"));
    await Promise.resolve();
    window.dispatchEvent(new Event("veylo:flush"));
    expect(lifecycle.saveEditorBody).toHaveBeenCalledExactlyOnceWith(item.id, page.doc);

    expect(lifecycle.report).not.toHaveBeenCalled();
    lifecycle.nextEditor.onChange.mock.calls.at(-1)?.[0]();
    window.dispatchEvent(new Event("veylo:flush"));
    expect(lifecycle.saveEditorBody).toHaveBeenLastCalledWith(next.id, nextPage.doc);
    expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
  } finally {
    flushSync(() => root.render(null));
    nextPage.doc.destroy();
  }
});

it("persists local Y.UndoManager undo/redo edits and ignores remote or readOnly transactions", () => {
  vi.useFakeTimers();
  const fragment = page.doc.getXmlFragment("body");
  const undoManager = new Y.UndoManager(fragment, { trackedOrigins: new Set(["local-edit"]) });

  try {
    render(false);
    page.doc.transact(() => {
      const el = new Y.XmlElement("paragraph");
      el.insert(0, [new Y.XmlText("hello")]);
      fragment.insert(0, [el]);
    }, "local-edit");
    expect(lifecycle.markPageDirty).not.toHaveBeenCalled();

    undoManager.undo();
    expect(lifecycle.markPageDirty).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(450);
    expect(lifecycle.saveEditorBody).toHaveBeenCalledExactlyOnceWith(item.id, page.doc);

    undoManager.redo();
    expect(lifecycle.markPageDirty).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(450);
    expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);

    const remote = new Y.Doc();
    try {
      remote.getXmlFragment("body").insert(0, [new Y.XmlElement("paragraph")]);
      Y.applyUpdate(page.doc, Y.encodeStateAsUpdate(remote), "remote");
      vi.advanceTimersByTime(450);
      expect(lifecycle.markPageDirty).toHaveBeenCalledTimes(2);
      expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
    } finally {
      remote.destroy();
    }

    render(false, true);
    undoManager.undo();
    vi.advanceTimersByTime(450);
    expect(lifecycle.markPageDirty).toHaveBeenCalledTimes(2);
    expect(lifecycle.saveEditorBody).toHaveBeenCalledTimes(2);
  } finally {
    undoManager.destroy();
  }
});
