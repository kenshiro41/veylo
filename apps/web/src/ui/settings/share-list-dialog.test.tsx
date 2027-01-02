import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { useVault } from "@/application/vault.client";
import { ShareListDialog } from "@/ui/settings/share-list-dialog.client";
import { api } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import { generateRecoveryKey, setupSyncedVault } from "@veylo/crypto";
import { testSession } from "../../../../../tests/fixtures/session";

const closeMock = vi.fn();

let root: Root;
let container: HTMLDivElement;

async function setupOpenPersonalVault() {
  const { bundle } = await setupSyncedVault(generateRecoveryKey());
  const notesVault = bundle.vaults.find((vault) => vault.kind === "notes");
  if (!notesVault) throw new Error("notes vault missing");
  const itemA = { ...createItem(), title: "公開メモA" };
  useVault.setState({
    phase: "open",
    session: { ...testSession(true), userId: bundle.id },
    bundle,
    pendingKeys: undefined,
    workspaceId: notesVault.id,
    items: [itemA],
    selected: undefined,
  });
  return { vaultId: notesVault.id, itemA };
}

beforeEach(() => {
  closeMock.mockReset();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  useVault.reset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  useVault.reset();
  vi.restoreAllMocks();
});

it("renders nothing when no personal share vault is active", () => {
  flushSync(() => root.render(createElement(ShareListDialog, { close: closeMock })));
  expect(container.textContent).toBe("");
});

it("shows empty notice, handles fetch failure with retry, visits a page, and revokes single and bulk shares", async () => {
  const { itemA } = await setupOpenPersonalVault();
  const rowA = {
    id: "share-1",
    pageId: itemA.id,
    createdAt: 1_700_000_000_000,
    expiresAt: null,
  };
  const rowDeleted = {
    id: "share-2",
    pageId: crypto.randomUUID(),
    createdAt: 1_700_000_100_000,
    expiresAt: 1_700_100_000_000,
  };
  const listSpy = vi
    .spyOn(api.v1.shares, "list")
    .mockRejectedValueOnce(new Error("network"))
    .mockResolvedValueOnce([rowA, rowDeleted]);
  const revokeSpy = vi.spyOn(api.v1.shares, "revoke").mockResolvedValue(undefined);

  flushSync(() => root.render(createElement(ShareListDialog, { close: closeMock })));

  // Initial fetch error + retry
  await expect.element(page.getByText("リンク一覧を取得できません。")).toBeVisible();
  await page.getByRole("button", { name: "再試行" }).click();

  await expect.element(page.getByRole("button", { name: "公開メモA" })).toBeVisible();
  await expect.element(page.getByText(/削除済み・未同期のページ/)).toBeVisible();
  expect(listSpy).toHaveBeenCalledTimes(2);

  // Visit page dispatches flush, selects page, and closes
  const flushed = vi.fn();
  window.addEventListener("veylo:flush", flushed, { once: true });
  await page.getByRole("button", { name: "公開メモA" }).click();
  expect(flushed).toHaveBeenCalledTimes(1);
  expect(useVault.getState().selected).toBe(itemA.id);
  expect(closeMock).toHaveBeenCalledTimes(1);

  // Toggle checkboxes on/off and bulk revoke
  const checkboxes = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(checkboxes).toHaveLength(2);
  await page.elementLocator(checkboxes[0]).click();
  await expect.element(page.getByRole("button", { name: "選択した1件の共有を停止" })).toBeVisible();
  // Untoggle and re-toggle
  await page.elementLocator(checkboxes[0]).click();
  await expect
    .element(page.getByRole("button", { name: "選択した1件の共有を停止" }))
    .not.toBeInTheDocument();
  await page.elementLocator(checkboxes[0]).click();
  await page.getByRole("button", { name: "選択した1件の共有を停止" }).click();

  await expect.poll(() => revokeSpy.mock.calls).toStrictEqual([["share-1"]]);
  await expect.element(page.getByRole("button", { name: "公開メモA" })).not.toBeInTheDocument();

  // Single revoke error shows failure notice
  revokeSpy.mockRejectedValueOnce(new Error("fail"));
  await page.getByRole("button", { name: "共有を停止" }).click();
  await expect
    .element(page.getByText("停止できなかったリンクがあります。一覧を開き直して確認してください。"))
    .toBeVisible();

  // Single revoke success leaves empty state
  revokeSpy.mockResolvedValueOnce(undefined);
  await page.getByRole("button", { name: "共有を停止" }).click();
  await expect.element(page.getByText("有効な閲覧リンクはありません。")).toBeVisible();
});

it("stops revoking if the vault closes or switches mid-operation", async () => {
  const { itemA } = await setupOpenPersonalVault();
  vi.spyOn(api.v1.shares, "list").mockResolvedValue([
    { id: "share-1", pageId: itemA.id, createdAt: 1_700_000_000_000, expiresAt: null },
    { id: "share-2", pageId: itemA.id, createdAt: 1_700_000_100_000, expiresAt: null },
  ]);
  const revokeSpy = vi.spyOn(api.v1.shares, "revoke").mockImplementation(async () => {
    useVault.setState({ phase: "locked" });
  });

  flushSync(() => root.render(createElement(ShareListDialog, { close: closeMock })));
  await expect.element(page.getByRole("button", { name: "公開メモA" }).first()).toBeVisible();

  const checkboxes = document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  await page.elementLocator(checkboxes[0]).click();
  await page.elementLocator(checkboxes[1]).click();
  await page.getByRole("button", { name: "選択した2件の共有を停止" }).click();

  await expect.poll(() => revokeSpy).toHaveBeenCalledTimes(1);
});
