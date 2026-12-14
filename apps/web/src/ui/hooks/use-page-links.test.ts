import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import { createItem, type Item } from "@veylo/core";
import { requireValue } from "../../../../../tests/fixtures/required";
const vault = vi.hoisted(() => ({
  state: { items: [] as Item[], selected: null },
  set: vi.fn(),
  attachment: vi.fn(),
  report: vi.fn(),
  push: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ history: { push: vault.push } }) }));
vi.mock("@/application/vault.client", () => ({
  useVault: { getState: () => vault.state, setState: vault.set },
  attachmentUrl: vault.attachment,
  releaseAttachmentUrl: (url: string) => URL.revokeObjectURL(url),
  report: vault.report,
}));
let root: Root;
let container: HTMLDivElement;
let originalUrl: string;
const choose = vi.fn();
const preventDefault = (event: Event) => event.preventDefault();
function Links({ href }: { href: string }) {
  return createElement(
    "main",
    { onClickCapture: usePageLinks(choose) },
    createElement("a", { href }, "Linked file"),
  );
}
beforeEach(() => {
  originalUrl = location.href;
  window.history.replaceState(window.history.state, "", location.pathname);
  vault.state.items = [createItem()];
  vault.state.selected = null;
  vault.set.mockReset();
  vault.attachment.mockReset();
  vault.report.mockReset();
  vault.push.mockReset();
  choose.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  window.history.replaceState(window.history.state, "", originalUrl);
  vi.restoreAllMocks();
});
const mount = (href: string) => flushSync(() => root.render(createElement(Links, { href })));
const click = () =>
  requireValue(container.querySelector("a")).dispatchEvent(
    new MouseEvent("click", { bubbles: true, cancelable: true }),
  );
it("selects an internal page and reports a missing destination", () => {
  const item = vault.state.items[0];
  mount(`#page=${item.id}`);
  expect(click()).toBe(false);
  expect(choose).toHaveBeenCalledExactlyOnceWith(item);
  expect(location.hash).toBe("");
  mount(`#page=${crypto.randomUUID()}`);
  click();
  expect(vault.report).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "ページが見つからないか、アクセス権限がありません",
    }) as unknown,
  );
});
it("opens workspace page links through the router", () => {
  const path = `/${crypto.randomUUID()}/pages/${crypto.randomUUID()}`;
  mount(path);
  expect(click()).toBe(false);
  expect(vault.push).toHaveBeenCalledExactlyOnceWith(path);
  expect(choose).not.toHaveBeenCalled();
});
it("releases delayed attachment URLs without downloading after the workspace has closed", async () => {
  let release!: (url: string) => void;
  vault.attachment.mockReturnValue(
    new Promise<string>((resolve) => {
      release = resolve;
    }),
  );
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  mount(`#file=${crypto.randomUUID()}`);
  click();
  flushSync(() => root.render(null));
  const url = URL.createObjectURL(new Blob(["file"]));
  release(url);
  await expect.poll(() => revoked.mock.calls).toContainEqual([url]);
  expect(download).not.toHaveBeenCalled();
});
it("revokes completed downloads and clears their timer when the workspace unmounts", async () => {
  const url = URL.createObjectURL(new Blob(["file"]));
  vault.attachment.mockResolvedValue(url);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const revoked = vi.spyOn(URL, "revokeObjectURL");
  mount(`#file=${crypto.randomUUID()}`);
  click();
  await expect.poll(() => download.mock.calls.length).toBe(1);
  flushSync(() => root.render(null));
  expect(revoked).toHaveBeenCalledExactlyOnceWith(url);
});

it("flushes edits without preventing native navigation on external http(s) links", () => {
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  container.addEventListener("click", preventDefault);
  try {
    mount("https://example.org/external");
    const anchor = requireValue(container.querySelector("a"));
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchor.dispatchEvent(event);
    expect(flushed).toHaveBeenCalledOnce();
    expect(vault.push).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
  } finally {
    container.removeEventListener("click", preventDefault);
    window.removeEventListener("veylo:flush", flushed);
  }
});

it("blocks unsafe javascript links in capture phase", () => {
  mount("javascript:alert(1)");
  expect(click()).toBe(false);
  expect(vault.push).not.toHaveBeenCalled();
  expect(choose).not.toHaveBeenCalled();
});
