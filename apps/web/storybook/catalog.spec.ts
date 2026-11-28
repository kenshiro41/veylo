import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

async function checkAccessibility(page: Page) {
  const result = await new AxeBuilder({ page })
    .include(".story-canvas")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
}

for (const theme of ["light", "dark"]) {
  for (const viewport of [
    { width: 1280, height: 900 },
    { width: 390, height: 844 },
  ]) {
    test(`catalog renders and supports selection: ${theme} ${viewport.width}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/iframe.html?id=primitives-searchselect--default&globals=theme:${theme}`);
      const trigger = page.getByRole("button", { name: "表示順 タイトル順" });
      await expect(trigger).toBeVisible();
      const canvas = page.locator(".story-canvas");
      const dark = theme === "dark";
      await expect(canvas).toHaveCSS(
        "background-color",
        dark ? "rgb(24, 33, 49)" : "rgb(255, 255, 255)",
      );
      await expect(trigger).toHaveCSS("color", dark ? "rgb(226, 232, 240)" : "rgb(48, 58, 75)");
      await checkAccessibility(page);
      await trigger.focus();
      await page.keyboard.press("Enter");
      const search = page.getByRole("combobox", { name: "表示順を検索" });
      await expect(search).toBeVisible();
      await expect(page.getByRole("option", { name: "更新順" })).toBeVisible();
      await expect(search).toHaveCSS(
        "background-color",
        dark ? "rgb(20, 29, 44)" : "rgb(248, 250, 255)",
      );
      await checkAccessibility(page);
      await search.fill("更新");
      const option = page.getByRole("option", { name: "更新順" });
      await expect(option).toBeVisible();
      await option.click();
      await expect(page.getByRole("button", { name: "表示順 更新順" })).toBeVisible();
    });
  }
}

test("dialog opens and closes from the catalog", async ({ page }) => {
  await page.goto("/iframe.html?id=primitives-dialog--default");
  const trigger = page.getByRole("button", { name: "確認を開く" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "確認" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});

test("tag catalog adds comma-separated tags and retains options when selection changes", async ({
  page,
}) => {
  await page.goto("/iframe.html?id=primitives-tagselect--default");
  const trigger = page.getByRole("button", { name: /^タグ /u });
  const search = page.getByRole("combobox", { name: "タグを検索", exact: true });
  await trigger.click();
  await expect(search).toBeVisible();
  const query = "仕事, 新規, , 調査, 新規";
  await search.fill(query);
  await page.getByRole("option", { name: `「${query}」を追加`, exact: true }).click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 新規, 調査");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await trigger.click();
  await expect(search).toBeVisible();
  await search.fill("");
  const added = page.getByRole("option", { name: "新規", exact: true });
  await expect(added).toHaveAttribute("aria-selected", "true");
  await added.click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 調査");
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();
  await trigger.click();
  await expect(search).toBeVisible();
  await search.fill("新規");
  await expect(added).toHaveAttribute("aria-selected", "false");
  await added.click();
  await expect(trigger).toHaveAccessibleName("タグ 仕事, 調査, 新規");
});
