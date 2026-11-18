import { registerFixtureHooks, openSample } from "./editor-style.fixture";
import { test, expect } from "@playwright/test";
registerFixtureHooks();
test("ブロックメニューは見出し・複数行・入れ子の本文の上下中央に揃う", async ({ page }) => {
  await openSample(page);
  const menu = page.locator(".bn-side-menu");
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const blocks = page.locator(".bn-editor .bn-block-content");
    for (let index = 0; index < (await blocks.count()); index++) {
      const block = blocks.nth(index);
      if (!(await block.isVisible())) continue;
      await block.scrollIntoViewIfNeeded();
      await block.hover({ position: { x: 40, y: 10 } });
      await expect(menu).toBeVisible();
      const type = await block.getAttribute("data-content-type");
      await expect
        .poll(
          async () => {
            const content = await block.boundingBox();
            const side = await menu.boundingBox();
            if (!content || !side) return Number.POSITIVE_INFINITY;
            return Math.abs(side.y + side.height / 2 - content.y - content.height / 2);
          },
          { message: `${width}px ${type}: メニューと本文の中心が揃う` },
        )
        .toBeLessThan(1);
    }
  }
  const last = page.getByText("最後の段落", { exact: true });
  await last.hover();
  await page.getByRole("button", { name: "ブロックメニュー", exact: true }).click();
  await page.getByRole("menuitem", { name: "削除", exact: true }).click();
  await expect(last).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "大きな見出し", exact: true })).toHaveCount(1);
});
test("ツールバーと色メニューに不要なスクロールバーを出さず、テーマを継承する", async ({ page }) => {
  await openSample(page);
  for (const dark of [false, true]) {
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    const paragraph = page
      .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
      .first();
    await paragraph.click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await expect(toolbar).not.toHaveCSS("overflow-x", "scroll");
    await expect(toolbar).not.toHaveCSS("overflow-y", "scroll");
    expect(await toolbar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
    await page.getByRole("button", { name: "色", exact: true }).click();
    const menu = page.locator(".bn-color-picker-dropdown");
    await expect(menu).toBeVisible();
    await expect(menu).not.toHaveCSS("overflow-x", "scroll");
    expect(await menu.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(
      await menu.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      }),
    ).toBeGreaterThan(0);
    const surface = await menu.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const editor = document.querySelector(".bn-editor");
      if (!editor) throw new Error("Missing editor");
      return {
        color: getComputedStyle(element).color,
        background: getComputedStyle(element).backgroundColor,
        editorBackground: getComputedStyle(editor).backgroundColor,
        foreground: [0.2, 0.5, 0.8].every((position) =>
          element.contains(
            document.elementFromPoint(
              rect.left + rect.width / 2,
              rect.top + rect.height * position,
            ),
          ),
        ),
      };
    });
    expect(surface.foreground).toBe(true);
    expect(surface.background).toBe(surface.editorBackground);
    expect(surface.background).not.toBe(surface.color);
    await page.keyboard.press("Escape");
  }
});
