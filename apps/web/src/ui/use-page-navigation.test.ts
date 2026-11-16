import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import type * as RouterModule from "@tanstack/react-router";
import { createMemoryHistory } from "@tanstack/react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createItem } from "@veylo/core";
import { useVault } from "../application/vault.client";
import { usePageNavigation } from "./use-page-navigation";

const navigation = vi.hoisted(() => ({
  history: undefined as unknown as ReturnType<typeof createMemoryHistory>,
  switchWorkspace: vi.fn(),
  report: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof RouterModule>()),
  useRouter: () => navigation,
}));
vi.mock("../application/vault.client", async () => {
  const { create } = await import("zustand");
  return {
    useVault: create(() => ({
      phase: "locked",
      items: [],
      selected: null,
      workspaceId: null,
      workspaces: [],
    })),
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
function Navigation() {
  usePageNavigation();
  return null;
}
const mount = (url = "/") => {
  navigation.history = createMemoryHistory({ initialEntries: [url] });
  flushSync(() => root.render(createElement(Navigation)));
};
beforeEach(() => {
  useVault.setState(useVault.getInitialState(), true);
  useVault.setState({
    phase: "open",
    items: [first, second],
    selected: first.id,
    workspaceId,
    workspaces: [
      { id: workspaceId, ownerId: crypto.randomUUID(), metadata: null, name: "Personal" },
    ],
  });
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
  expect(navigation.history.location.pathname).toBe(path(first.id));
  expect(navigation.history.length).toBe(1);
  useVault.setState({ selected: second.id });
  expect(navigation.history.location.pathname).toBe(path(second.id));
  useVault.setState({ items: [{ ...first, title: "Edited" }, second], selected: second.id });
  expect(navigation.history.length).toBe(2);
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed);
  navigation.history.back();
  expect(useVault.getState().selected).toBe(first.id);
  expect(flushed).toHaveBeenCalled();
  navigation.history.forward();
  expect(useVault.getState().selected).toBe(second.id);
  expect(navigation.history.length).toBe(2);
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
  expect(navigation.history.location.pathname).toBe(path(second.id));
});

it("converts old page hashes without adding an extra history entry", () => {
  mount(`/#page=${second.id}`);
  expect(useVault.getState().selected).toBe(second.id);
  expect(navigation.history.location.href).toBe(path(second.id));
  expect(navigation.history.length).toBe(1);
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
  expect(navigation.history.length).toBe(1);
  expect(navigation.history.location.pathname).toBe(path(second.id, otherWorkspaceId));
});

it.each([
  () => path(first.id, crypto.randomUUID()),
  () => path(first.id, "invalid-workspace"),
  () => path("invalid-page"),
])("does not select a current page or switch workspaces for an inaccessible URL", (url) => {
  mount(url());
  expect(useVault.getState().items.some((item) => item.id === useVault.getState().selected)).toBe(
    false,
  );
  expect(navigation.switchWorkspace).not.toHaveBeenCalled();
  expect(navigation.history.length).toBe(1);
});

it("keeps a missing page URL until synchronization supplies the page", () => {
  const missing = createItem();
  mount(path(missing.id));
  expect(useVault.getState().selected).toBe(missing.id);
  useVault.setState({ items: [first, second, missing] });
  expect(navigation.history.location.pathname).toBe(path(missing.id));
  expect(useVault.getState().selected).toBe(missing.id);
});

it("replaces the deleted page and stops listening after unmounting", () => {
  mount(path(first.id));
  useVault.setState({ items: [second], selected: second.id });
  expect(navigation.history.location.pathname).toBe(path(second.id));
  expect(navigation.history.length).toBe(1);
  flushSync(() => root.render(null));
  navigation.history.push(path(first.id));
  expect(useVault.getState().selected).toBe(second.id);
  useVault.setState({ selected: first.id });
  expect(navigation.history.length).toBe(2);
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
  navigation.history.push(path(second.id, otherWorkspaceId));
  navigation.history.back();
  release();
  await expect.poll(() => navigation.switchWorkspace.mock.calls.length).toBe(2);
  release();
  await expect.poll(() => useVault.getState().selected).toBe(first.id);
  expect(useVault.getState().workspaceId).toBe(workspaceId);
  expect(navigation.history.location.pathname).toBe(path(first.id));
});
