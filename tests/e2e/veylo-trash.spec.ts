import { expect, test } from "@playwright/test";
import { addBlankPage } from "../fixtures/browser/ui-regression.fixture";
import {
  createVault,
  registerFixtureHooks,
  human,
  passkey,
  register,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("モバイル幅でゴミ箱を開き、オフラインでキーボードから復元する", async ({ page, context }) => {
  await createVault(page);
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await page
    .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
    .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
    .click();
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

test("ゴミ箱からメモを完全削除できる", async ({ page }) => {
  const recovery = await createVault(page);
  await human(page);
  await passkey(page, true);
  await register(page, recovery);
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await page
    .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
    .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
    .click();
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  await expect(dialog.getByText("使い方")).toBeVisible();
  await dialog.getByRole("button", { name: "完全削除", exact: true }).click();
  await dialog.getByRole("button", { name: "完全に削除する", exact: true }).click();
  await expect(dialog.getByText("ゴミ箱は空です")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "ゴミ箱" }).getByText("ゴミ箱は空です"),
  ).toBeVisible();
});

test("端末専用保管庫で一括削除をキャンセルしてからゴミ箱を空にする", async ({ page }) => {
  await createVault(page);
  await addBlankPage(page);
  for (let i = 0; i < 2; i++) {
    await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
    await page
      .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
      .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
      .click();
  }
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱" });
  const empty = dialog.getByRole("button", { name: "ゴミ箱を空にする" });
  await empty.click();
  await expect(dialog.getByText(/2件のページ/)).toBeVisible();
  await dialog.getByRole("button", { name: "キャンセル" }).click();
  await expect(dialog.getByRole("listitem")).toHaveCount(2);
  await empty.click();
  await dialog.getByRole("button", { name: "完全に削除する" }).click();
  await expect(dialog.getByText("ゴミ箱は空です")).toBeVisible();
});
