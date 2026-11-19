const render = (dark: boolean, readOnly = false) =>
  flushSync(() =>
    root.render(createElement(StrictMode, null, createElement(Editor, { item, dark, readOnly }))),
  );
import { type PageDocument } from "../application/page-crdt.client";
import { type Root, createRoot } from "react-dom/client";
import { createContext, createElement, StrictMode, Suspense } from "react";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createItem } from "@veylo/core";
import Editor from "./editor.client";
const lifecycle = vi.hoisted(() => ({
  page: vi.fn<() => PageDocument>(),
  onChange: vi.fn(() => () => {}),
  suspend: false,
}));
vi.mock("../application/vault.client", () => ({
  pageDocument: lifecycle.page,
  useVault: Object.assign(
    (select: (state: { cloud: boolean; approved: boolean }) => boolean) =>
      select({ cloud: false, approved: false }),
    { getState: () => ({ phase: "open" }) },
  ),
}));
vi.mock("@blocknote/react", () => ({
  BlockNoteViewRaw: ({ editable }: { editable: boolean }) =>
    createElement("div", { contentEditable: editable }),
  ComponentsContext: createContext(undefined),
  FormattingToolbarController: () => null,
  SideMenuController: () => null,
  useCreateBlockNote: () => {
    if (lifecycle.suspend) throw new Promise<void>(() => {});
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
