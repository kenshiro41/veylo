import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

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
      if (theme === "dark") {
        await expect(canvas).toHaveClass(/\bdark\b/u);
      } else {
        await expect(canvas).not.toHaveClass(/\bdark\b/u);
      }
      const result = await new AxeBuilder({ page })
        .include(".story-canvas")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(result.violations).toEqual([]);
      await trigger.focus();
      await page.keyboard.press("Enter");
      const search = page.getByRole("combobox", { name: "表示順を検索" });
      await expect(search).toBeVisible();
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
