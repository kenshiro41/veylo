import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import Panels from "@/ui/panels.client";
import { createItem } from "@veylo/core";

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  conflicts: vi.fn(),
  resolve: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  report: vi.fn(),
}));

vi.mock("@/application/vault.client", async () => {
  const { createStateStore } = await import("@/application/vault-state.client");
  return {
    useVault: createStateStore(() => ({
      items: [],
      selected: null as string | null,
      workspaceId: null,
      workspaces: [],
    })),
    isWorkspaceReadOnly: () => false,
    history: mocks.history,
    conflicts: mocks.conflicts,
    resolve: mocks.resolve,
    save: mocks.save,
    remove: mocks.remove,
    report: mocks.report,
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  useVault.setState({ items: [], selected: null, workspaceId: null, workspaces: [] });
  mocks.history.mockReset();
  mocks.conflicts.mockReset();
  mocks.resolve.mockReset();
  mocks.save.mockReset();
  mocks.remove.mockReset();
  mocks.report.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it("shows empty state in HistoryDialog when no revisions exist instead of infinite loading", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const deferred = Promise.withResolvers<[]>();
  mocks.history.mockReturnValueOnce(deferred.promise);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("履歴を読み込んでいます…")).toBeVisible();
  deferred.resolve([]);
  await expect.element(page.getByText("変更履歴はまだありません。")).toBeVisible();
  await expect.element(page.getByText("履歴を読み込んでいます…")).not.toBeInTheDocument();
});

it("shows an error alert in HistoryDialog when loading history fails", async () => {
  const item = createItem();
  useVault.setState({ items: [item], selected: item.id });
  const failure = new Error("history read failed");
  mocks.history.mockRejectedValueOnce(failure);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "history", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByRole("alert")).toHaveTextContent("履歴を読み込めませんでした。");
  expect(mocks.report).toHaveBeenCalledWith(failure);
});

it("auto-closes ConflictsDialog after resolving the last conflict and shows empty state when none exist", async () => {
  const item = createItem();
  const conflict = {
    id: item.id,
    localItem: { ...item, title: "Local Title" },
    remoteItem: { ...item, title: "Remote Title" },
    version: 2,
  };
  mocks.conflicts.mockResolvedValueOnce([conflict]).mockResolvedValueOnce([]);
  mocks.resolve.mockResolvedValueOnce(undefined);
  const close = vi.fn();
  flushSync(() => root.render(createElement(Panels, { panel: "conflicts", close, open: vi.fn() })));
  await page.getByRole("button", { name: "この端末を残す", exact: true }).click();
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());

  flushSync(() => root.render(null));
  mocks.conflicts.mockResolvedValueOnce([]);
  flushSync(() =>
    root.render(createElement(Panels, { panel: "conflicts", close: vi.fn(), open: vi.fn() })),
  );
  await expect.element(page.getByText("未解決の競合はありません。")).toBeVisible();
});
