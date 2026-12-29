import { test, expect } from "@playwright/test";
import { registerFixtureHooks, createVault } from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("ページを複製すると本文・タグを引き継ぎ、複製先だけ編集できる", async ({ page }) => {
  await createVault(page);

  const title = page.getByLabel("ページタイトル");
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await title.fill("複製元");
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("仕事");
  await page.getByRole("option", { name: "「仕事」を追加", exact: true }).click();
  await title.click();
  await editor.click();
  await page.keyboard.type("複製される本文");
  await expect(editor).toContainText("複製される本文");

  await page.getByRole("button", { name: "ページをロック", exact: true }).click();
  const locked = page.getByTestId("page-lock-badge");
  await expect(locked).toBeVisible();
  await page.getByRole("button", { name: "ページを複製", exact: true }).click();

  await expect(title).toHaveValue("複製元のコピー");
  await expect(editor).toContainText("複製される本文");
  await expect(page.getByRole("button", { name: /^タグ / })).toContainText("仕事");
  await expect(page.getByRole("button", { name: "ページをロック", exact: true })).toBeVisible();

  await title.fill("複製先だけ変更");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" 複製先の追記");
  await expect(editor).toContainText("複製先の追記");

  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /複製元$/ })
    .click();
  await expect(title).toHaveValue("複製元");
  await expect(locked).toBeVisible();
  await expect(page.getByTestId("document")).toContainText("複製される本文");
  await expect(page.getByTestId("document")).not.toContainText("複製先の追記");
});
