import type * as RouterModule from "@tanstack/react-router";
import { createMemoryHistory } from "@tanstack/react-router";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useVault } from "@/application/vault.client";
import { usePageNavigation } from "@/ui/hooks/use-page-navigation";
import { createItem } from "@veylo/core";
const navigation = vi.hoisted(() => ({ switchWorkspace: vi.fn(), report: vi.fn() }));
let history: ReturnType<typeof createMemoryHistory>;
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof RouterModule>()),
  useRouter: () => ({ history }),
}));
vi.mock("@/application/vault.client", async () => {
  const { useVault: vault } = await import("@/application/vault-state.client");
  return {
    useVault: vault,
    switchWorkspace: navigation.switchWorkspace,
    report: navigation.report,
  };
});
const workspaceId = crypto.randomUUID();
const otherWorkspaceId = crypto.randomUUID();
const first = createItem();
const second = createItem();
const path = (id: string, workspace: string = workspaceId) => `/${workspace}/pages/${id}`;
let root: Root;
let container: HTMLDivElement;
const setPanel = vi.fn();
function Navigation() {
  usePageNavigation(setPanel);
  return null;
}
const mount = (url = "/") => {
  history = createMemoryHistory({ initialEntries: [url] });
  flushSync(() => root.render(createElement(Navigation)));
};
beforeEach(() => {
  useVault.reset();
  useVault.setState({
    phase: "open",
    items: [first, second],
    selected: first.id,
    workspaceId,
    workspaces: [
      { id: workspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Personal" },
    ],
  });
  setPanel.mockReset();
  navigation.switchWorkspace.mockReset();
  navigation.report.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});
it("replaces the initial URL, pushes page choices and follows back and forward", () => {
  mount();
  expect(history.location.pathname).toBe(path(first.id));
  expect(history).toHaveLength(1);
  useVault.setState({ selected: second.id });
  expect(history.location.pathname).toBe(path(second.id));
  useVault.setState({ items: [{ ...first, title: "Edited" }, second], selected: second.id });
  expect(history).toHaveLength(2);
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  history.back();
  expect(useVault.getState().selected).toBe(first.id);
  expect(flushed).toHaveBeenCalled();
  history.forward();
  expect(useVault.getState().selected).toBe(second.id);
  expect(history).toHaveLength(2);
  window.removeEventListener("veylo:flush", flushed);
});
it("preserves a deep link while locked and selects it after unlocking", () => {
  useVault.setState({
    phase: "locked",
    selected: null,
    items: [],
    workspaceId: null,
    workspaces: [],
  });
  mount(path(second.id));
  expect(useVault.getState().selected).toBeNull();
  useVault.setState({ phase: "open" });
  expect(useVault.getState().selected).toBeNull();
  useVault.setState({
    workspaceId,
    workspaces: [
      { id: workspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Personal" },
    ],
  });
  expect(useVault.getState().selected).toBe(second.id);
  expect(history.location.pathname).toBe(path(second.id));
});
it("converts old page hashes without adding an extra history entry", () => {
  mount(`/#page=${second.id}`);
  expect(useVault.getState().selected).toBe(second.id);
  expect(history.location.href).toBe(path(second.id));
  expect(history).toHaveLength(1);
});
it("switches only to a workspace in the unlocked vault", async () => {
  useVault.setState({
    workspaces: [
      ...useVault.getState().workspaces,
      { id: otherWorkspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Shared" },
    ],
  });
  navigation.switchWorkspace.mockImplementation(async (id: string) => {
    useVault.setState({ workspaceId: id, selected: null, items: [] });
    useVault.setState({ selected: first.id, items: [first, second] });
  });
  mount(path(second.id, otherWorkspaceId));
  await expect.poll(() => useVault.getState().selected).toBe(second.id);
  expect(navigation.switchWorkspace).toHaveBeenCalledExactlyOnceWith(otherWorkspaceId);
  expect(history).toHaveLength(1);
  expect(history.location.pathname).toBe(path(second.id, otherWorkspaceId));
});
it.for([
  ["unknown workspace", () => path(first.id, crypto.randomUUID())],
  ["invalid workspace", () => path(first.id, "invalid-workspace")],
  ["invalid page", () => path("invalid-page")],
] as const)(
  "does not select a current page or switch workspaces for an inaccessible URL (%s)",
  ([_label, url]) => {
    mount(url());
    expect(useVault.getState().items.some((item) => item.id === useVault.getState().selected)).toBe(
      false,
    );
    expect(navigation.switchWorkspace).not.toHaveBeenCalled();
    expect(history).toHaveLength(1);
  },
);
it("keeps a missing page URL until synchronization supplies the page", () => {
  const missing = createItem();
  mount(path(missing.id));
  expect(useVault.getState().selected).toBe(missing.id);
  useVault.setState({ items: [first, second, missing] });
  expect(history.location.pathname).toBe(path(missing.id));
  expect(useVault.getState().selected).toBe(missing.id);
});
it("replaces the deleted page and stops listening after unmounting", () => {
  mount(path(first.id));
  useVault.setState({ items: [second], selected: second.id });
  expect(history.location.pathname).toBe(path(second.id));
  expect(history).toHaveLength(1);
  flushSync(() => root.render(null));
  history.push(path(first.id));
  expect(useVault.getState().selected).toBe(second.id);
  useVault.setState({ selected: first.id });
  expect(history).toHaveLength(2);
});
it("follows the latest URL when back is pressed during a workspace switch", async () => {
  useVault.setState({
    workspaces: [
      ...useVault.getState().workspaces,
      { id: otherWorkspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Shared" },
    ],
  });
  let release!: () => void;
  navigation.switchWorkspace.mockImplementation(
    (id: string) =>
      new Promise<void>((resolve) => {
        release = () => {
          useVault.setState({ workspaceId: id, selected: first.id, items: [first, second] });
          resolve();
        };
      }),
  );
  mount(path(first.id));
  history.push(path(second.id, otherWorkspaceId));
  history.back();
  release();
  await expect.poll(() => navigation.switchWorkspace.mock.calls.length).toBe(2);
  release();
  await expect.poll(() => useVault.getState().selected).toBe(first.id);
  expect(useVault.getState().workspaceId).toBe(workspaceId);
  expect(history.location.pathname).toBe(path(first.id));
});
it("replaces the URL with workspace root when the last page is deleted", () => {
  useVault.setState({ items: [first], selected: first.id });
  mount(path(first.id));
  expect(history.location.pathname).toBe(path(first.id));
  useVault.setState({ items: [], selected: null });
  expect(history.location.pathname).toBe("/");
  expect(history).toHaveLength(1);
  expect(useVault.getState().selected).toBeNull();
});

it("leaves unmatched routes unchanged even when vault state changes", () => {
  mount(path(first.id));
  history.push("/missing-route");
  expect(history.location.pathname).toBe("/missing-route");
  expect(useVault.getState().selected).toBe(first.id);
  useVault.setState({ selected: second.id });
  expect(history.location.pathname).toBe("/missing-route");
  useVault.setState({ phase: "locked" });
  useVault.setState({ phase: "setup", selected: null, items: [], workspaceId: null });
  expect(history.location.pathname).toBe("/missing-route");
  expect(history).toHaveLength(2);
});

it("preserves an unmatched URL reached during a workspace switch", async () => {
  useVault.setState({
    workspaces: [
      ...useVault.getState().workspaces,
      { id: otherWorkspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Shared" },
    ],
  });
  const pending = Promise.withResolvers<void>();
  navigation.switchWorkspace.mockImplementation(async () => {
    await pending.promise;
    useVault.setState({
      workspaceId: otherWorkspaceId,
      selected: first.id,
      items: [first, second],
    });
  });
  mount(path(first.id));
  history.push(path(second.id, otherWorkspaceId));
  history.push("/missing-route");
  pending.resolve();
  await expect.poll(() => useVault.getState().workspaceId).toBe(otherWorkspaceId);
  expect(history.location.pathname).toBe("/missing-route");
  expect(useVault.getState().selected).toBe(first.id);
});

it("restores the active page selection and URL when a cross-workspace navigation is rejected", async () => {
  useVault.setState({
    workspaces: [
      ...useVault.getState().workspaces,
      { id: otherWorkspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Shared" },
    ],
  });
  navigation.switchWorkspace.mockRejectedValueOnce(
    new Error("この端末に保存できていない変更があります。保存を再試行してください"),
  );
  mount(path(first.id));
  history.push(path(second.id, otherWorkspaceId));
  await expect.poll(() => navigation.report.mock.calls.length).toBe(1);
  expect(useVault.getState().workspaceId).toBe(workspaceId);
  expect(useVault.getState().selected).toBe(first.id);
  expect(history.location.pathname).toBe(path(first.id));
});

it("keeps a notification page through initial sign-in and clears it on logout", () => {
  useVault.setState({ phase: "loading" });
  mount(path(second.id));
  useVault.setState({ phase: "setup" });
  useVault.setState({ phase: "open" });
  expect(useVault.getState().selected).toBe(second.id);
  useVault.setState({ phase: "setup" });
  expect(history.location.href).toBe("/");
});

it("opens device settings once after unlocking a notification deep link", () => {
  useVault.setState({ phase: "locked" });
  mount("/?settings=devices");
  expect(setPanel).not.toHaveBeenCalled();
  useVault.setState({ phase: "open" });
  expect(setPanel).toHaveBeenCalledExactlyOnceWith({ panel: "devices" });
  expect(history.location.href).toBe(path(first.id));
});

it("follows only validated notification paths from the service worker", () => {
  mount();
  const serviceWorker = navigator.serviceWorker;
  const send = (url: string) =>
    serviceWorker.dispatchEvent(new MessageEvent("message", { data: { type: "veylo-push", url } }));
  send("//outside.invalid");
  send(path(second.id) + "?foo");
  expect(history).toHaveLength(1);
  send(path(second.id));
  expect(useVault.getState().selected).toBe(second.id);
  send("/?settings=devices");
  expect(setPanel).toHaveBeenLastCalledWith({ panel: "devices" });
  expect(history.location.href).toBe(path(second.id));
});
