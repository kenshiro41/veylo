import { AxeBuilder } from "@axe-core/playwright";
import { expect, test, type Locator, type Page } from "@playwright/test";

async function checkAccessibility(page: Page) {
  const result = await new AxeBuilder({ page })
    .include(".story-canvas")
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(result.violations).toEqual([]);
}

async function themeColors(canvas: Locator) {
  return canvas.evaluate((element) => {
    const style = getComputedStyle(element);
    const probe = document.createElement("span");
    probe.hidden = true;
    element.append(probe);
    const resolve = (token: string) => {
      const value = style.getPropertyValue(token).trim();
      if (!CSS.supports("color", value)) throw new Error(`Invalid color token: ${token}`);
      probe.style.color = value;
      return getComputedStyle(probe).color;
    };
    try {
      return { paper: resolve("--paper"), ink: resolve("--ink"), canvas: resolve("--canvas") };
    } finally {
      probe.remove();
    }
  });
}

async function checkSelection(page: Page, theme: "light" | "dark") {
  await page.goto(`/iframe.html?id=primitives-searchselect--default&globals=theme:${theme}`);
  const trigger = page.getByRole("button", { name: "表示順 タイトル順" });
  await expect(trigger).toBeVisible();
  const canvas = page.locator(".story-canvas");
  const colors = await themeColors(canvas);
  await expect(canvas).toHaveCSS("background-color", colors.paper);
  await expect(trigger).toHaveCSS("color", colors.ink);
  await checkAccessibility(page);
  await trigger.focus();
  await page.keyboard.press("Enter");
  const search = page.getByRole("combobox", { name: "表示順を検索" });
  await expect(search).toBeVisible();
  await expect(page.getByRole("listbox", { name: "表示順", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "更新順" })).toBeVisible();
  await expect(search).toHaveCSS("background-color", colors.canvas);
  await checkAccessibility(page);
  await search.fill("更新");
  const option = page.getByRole("option", { name: "更新順" });
  await expect(option).toBeVisible();
  await option.click();
  await expect(page.getByRole("button", { name: "表示順 更新順" })).toBeVisible();
  return colors;
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`catalog applies themes and supports selection: ${viewport.width}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const light = await checkSelection(page, "light");
    const dark = await checkSelection(page, "dark");
    expect(dark).not.toEqual(light);
  });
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
  await expect(page.getByRole("listbox", { name: "タグ", exact: true })).toBeVisible();
  await checkAccessibility(page);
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

test("notice variants preserve announcement semantics", async ({ page }) => {
  await page.goto("/iframe.html?id=primitives-notice--error");
  await expect(page.getByRole("alert")).toHaveText("処理に失敗しました。");
  await checkAccessibility(page);
  await page.goto("/iframe.html?id=primitives-notice--success");
  await expect(page.getByRole("status")).toHaveText("保存しました。");
  await checkAccessibility(page);
  await page.goto("/iframe.html?id=primitives-notice--default");
  await expect(page.getByText("接続状態を確認してください。")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("disclosure opens and closes with the keyboard", async ({ page }) => {
  await page.goto("/iframe.html?id=primitives-disclosure--default");
  const summary = page.getByText("詳細設定", { exact: true });
  const content = page.getByText("詳細情報の例");
  await expect(content).toBeHidden();
  await summary.focus();
  await page.keyboard.press("Enter");
  await expect(content).toBeVisible();
  await expect(summary).toBeFocused();
  await checkAccessibility(page);
  await page.keyboard.press("Space");
  await expect(content).toBeHidden();
});
