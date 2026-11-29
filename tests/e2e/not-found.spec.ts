import { expect, test } from "@playwright/test";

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
