const render = (dark: boolean, readOnly = false) =>
  flushSync(() =>
    root.render(createElement(StrictMode, null, createElement(Editor, { item, dark, readOnly }))),
  );
import { createContext, createElement, StrictMode, Suspense } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Y from "yjs";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import Editor from "@/ui/editor/editor.client";
import { createItem } from "@veylo/core";
const lifecycle = vi.hoisted(() => ({
  page: vi.fn<() => PageDocument>(),
  onChange: vi.fn(() => () => {}),
  attachmentUrl: vi.fn(async (value: string) => `blob:${value}`),
  resolveFileUrl: undefined as ((value: string) => Promise<string>) | undefined,
  suspend: false,
}));
vi.mock("@/application/vault.client", () => ({
  attachmentUrl: lifecycle.attachmentUrl,
  pageDocument: lifecycle.page,
  useVault: Object.assign(
    (select: (state: { session: null }) => boolean) => select({ session: null }),
    { getState: () => ({ phase: "open" }) },
  ),
}));
vi.mock("@blocknote/react", () => ({
  BlockNoteViewRaw: ({ editable }: { editable: boolean }) =>
    createElement("div", { contentEditable: editable }),
  ComponentsContext: createContext(undefined),
  FormattingToolbarController: () => null,
  SideMenuController: () => null,
  useCreateBlockNote: (options?: { resolveFileUrl?: (value: string) => Promise<string> }) => {
    if (lifecycle.suspend) throw new Promise<void>(() => {});
    lifecycle.resolveFileUrl = options?.resolveFileUrl;
    return { onChange: lifecycle.onChange };
  },
}));
vi.mock("@blocknote/ariakit", () => ({ components: { FilePanel: {} } }));
let root: Root;
let container: HTMLDivElement;
let page: PageDocument;
const item = createItem();
beforeEach(() => {
  page = { doc: new Y.Doc(), id: item.id, base: item.id };
  lifecycle.page.mockReturnValue(page);
  lifecycle.suspend = false;
  lifecycle.onChange.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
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
  expect(updated).toHaveBeenCalledOnce();
  render(true);
  expect(updated).toHaveBeenCalledOnce();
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
