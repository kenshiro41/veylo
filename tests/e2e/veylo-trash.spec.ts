import { expect, test } from "@playwright/test";
import { createVault, registerFixtureHooks } from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("モバイル幅でゴミ箱を開き、オフラインでキーボードから復元する", async ({ page, context }) => {
  await createVault(page);
  await page.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("button", { name: "削除する", exact: true }).click();
  const title = page.getByTestId("page-link-title").filter({ hasText: "使い方" });
  await expect(title).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  await expect(dialog.getByText("使い方")).toBeVisible();
  await context.setOffline(true);
  await dialog.getByRole("button", { name: "復元", exact: true }).press("Enter");
  await dialog.getByRole("button", { name: "復元する" }).press("Enter");
  await expect(dialog.getByText("ゴミ箱は空です")).toBeVisible();
  await page.keyboard.press("Escape");
  await context.setOffline(false);
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(title).toBeVisible();
});
