import { expect, test } from "@playwright/test";
import { createVaultOnPage, unlockPasskey } from "../fixtures/browser/veylo.fixture";

test("存在しない URL からホームへ戻れる", async ({ page }) => {
  await page.goto("/missing-route");
  await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
  const home = page.getByRole("link", { name: "ホームに戻る" });
  await expect(home).toHaveAttribute("href", "/");
  await home.press("Enter");
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
});

test("404 画面は保存済みのダークテーマを使用する", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("veylo-theme", "dark"));
  await page.goto("/missing-route");
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
  await expect(page.getByRole("main")).toHaveCSS("color-scheme", "dark");
  await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
});

test("404 とホームでテーマ設定を共有する", async ({ page }) => {
  await page.goto("/missing-route");
  await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
  await page.getByRole("link", { name: "ホームに戻る" }).click();
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
  await page.goBack();
  await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
  await expect(page.getByRole("main")).toHaveCSS("color-scheme", "dark");
  await page.reload();
  await expect(page.getByRole("main")).toHaveCSS("color-scheme", "dark");
});

test("オフラインの404遷移でも編集が保存され、元の期限で自動ロックする", async ({ page }) => {
  await page.clock.install();
  await page.goto("/missing-route");
  // The offline traversal must stay within the hydrated document.
  await page.waitForFunction(() => !("$_TSR" in window));
  await page.getByRole("link", { name: "ホームに戻る" }).click();
  await createVaultOnPage(page);
  const pageUrl = page.url();
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await page.context().setOffline(true);
  try {
    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("404 transition draft");
    await page.goBack();
    await expect(page).toHaveURL("/missing-route");
    await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
    await expect(editor).toHaveCount(0);
    await page.clock.fastForward(301000);
    await page.goForward();
    await expect(page).toHaveURL(pageUrl);
    await expect(page.getByRole("heading", { name: "保管庫のロックを解除" })).toBeVisible();
    await unlockPasskey(page);
    await expect(editor).toContainText("404 transition draft");
  } finally {
    await page.context().setOffline(false);
  }
});
