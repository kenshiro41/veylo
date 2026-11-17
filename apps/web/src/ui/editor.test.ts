import { createElement, StrictMode, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createItem } from "@veylo/core";
import type { PageDocument } from "../application/page-crdt.client";
import Editor from "./editor.client";

const lifecycle = vi.hoisted(() => ({
  page: vi.fn<() => PageDocument>(),
  watch: vi.fn<() => () => void>(),
  stop: vi.fn(),
  suspend: false,
}));
vi.mock("../application/vault.client", () => ({
  pageDocument: lifecycle.page,
  watchPage: lifecycle.watch,
  useVault: Object.assign(
    (select: (state: { cloud: boolean; approved: boolean }) => boolean) =>
      select({ cloud: false, approved: false }),
    { getState: () => ({ phase: "open" }) },
  ),
}));
vi.mock("@blocknote/react", () => ({
  SideMenuController: () => null,
  useCreateBlockNote: () => {
    if (lifecycle.suspend) throw new Promise<void>(() => {});
    return { onChange: () => () => {} };
  },
}));
vi.mock("@blocknote/ariakit", () => ({ BlockNoteView: () => null }));

let root: Root;
let container: HTMLDivElement;
let page: PageDocument;
const item = createItem();
beforeEach(() => {
  page = { doc: new Y.Doc(), id: item.id, base: item.id };
  lifecycle.page.mockReturnValue(page);
  lifecycle.watch.mockReset().mockReturnValue(lifecycle.stop);
  lifecycle.stop.mockReset();
  lifecycle.suspend = false;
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
        createElement(Editor, { item, dark: false }),
      ),
    ),
  );
  expect(container.textContent).toBe("Loading editor");
  expect(page.doc.getMap("page").has("richText")).toBe(false);
  expect(lifecycle.watch).not.toHaveBeenCalled();
});

it("prepares the document once across Strict Mode effects and theme renders", () => {
  const updated = vi.fn();
  page.doc.on("update", updated);
  const render = (dark: boolean) =>
    flushSync(() =>
      root.render(createElement(StrictMode, null, createElement(Editor, { item, dark }))),
    );
  render(false);
  expect(page.doc.getMap("page").get("richText")).toBe(true);
  expect(updated).toHaveBeenCalledOnce();
  render(true);
  expect(updated).toHaveBeenCalledOnce();
  flushSync(() => root.render(null));
  expect(lifecycle.stop).toHaveBeenCalledTimes(lifecycle.watch.mock.calls.length);
});
