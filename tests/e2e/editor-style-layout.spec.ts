import { expect, test, type Page } from "@playwright/test";
import { requireValue } from "../fixtures/required";
import { openSample, selectSampleText } from "./editor-style.fixture";

async function expectTextInsideBlocks(page: Page) {
  const blocks = await page.locator(".bn-editor .bn-block-content").evaluateAll((elements) =>
    elements.flatMap((element) => {
      const inline = element.querySelector<HTMLElement>(":scope > .bn-inline-content");
      if (!inline || !element.getClientRects().length) return [];
      const bounds = element.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(inline);
      const rects = [...range.getClientRects()];
      const style = getComputedStyle(element);
      const block = element.closest(".bn-block");
      if (!block) throw new Error("Missing parent block");
      const toggle = block.querySelector(".bn-toggle-button")?.getBoundingClientRect();
      return [
        {
          type: element.getAttribute("data-content-type"),
          overflow: Math.max(
            0,
            ...rects.flatMap((rect) => [
              bounds.left - rect.left,
              rect.right - bounds.right,
              bounds.top - rect.top,
              rect.bottom - bounds.bottom,
            ]),
          ),
          padding: Number.parseFloat(style.paddingInlineEnd),
          radius: Number.parseFloat(style.borderTopRightRadius),
          parentRadius: Number.parseFloat(getComputedStyle(block).borderTopRightRadius),
          clipping: [style.overflowX, style.overflowY].some((value) =>
            ["hidden", "clip"].includes(value),
          ),
          toggleDifference:
            toggle &&
            Math.abs((toggle.top + toggle.bottom) / 2 - (rects[0].top + rects[0].bottom) / 2),
        },
      ];
    }),
  );
  expect(blocks.length).toBeGreaterThan(10);
  for (const block of blocks) {
    expect(block.overflow, `${block.type}: 文字と装飾が枠内に収まる`).toBeLessThanOrEqual(1);
    expect(block.padding, `${block.type}: 背景と文字の間の余白`).toBeGreaterThanOrEqual(4);
    expect(block.radius, `${block.type}: ブロックの角丸`).toBeGreaterThan(0);
    expect(block.parentRadius, `${block.type}: 背景全体の角丸`).toBeGreaterThan(0);
    expect(block.clipping, `${block.type}: 文字を切り取らない`).toBe(false);
    if (block.toggleDifference !== undefined) {
      expect(block.toggleDifference, "開閉ボタンが最初の行に揃う").toBeLessThan(3);
    }
  }
}
for (const dark of [false, true]) {
  test(`標準ブロックの文字・行間・配色を保ち、コードだけを横スクロールする（${dark ? "ダーク" : "ライト"}）`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 1000 });
    await openSample(page);
    if (dark) await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
    await expectTextInsideBlocks(page);
    const metrics = await page.locator(".bn-editor").evaluate((editor) => {
      function findElement(selector: string, root: ParentNode = editor) {
        const element = root.querySelector(selector);
        if (!element) throw new Error(`Missing ${selector}`);
        return element;
      }
      const paragraph = findElement('[data-content-type="paragraph"] .bn-inline-content');
      const style = getComputedStyle(paragraph);
      const checkbox = findElement('input[type="checkbox"]');
      const text = findElement('[data-content-type="checkListItem"] .bn-inline-content');
      const range = document.createRange();
      range.selectNodeContents(text);
      const firstLine = range.getClientRects()[0];
      const rect = checkbox.getBoundingClientRect();
      const pre = findElement("pre");
      const cell = findElement("td");
      return {
        font: Number.parseFloat(style.fontSize),
        line: Number.parseFloat(style.lineHeight),
        headings: ["h1", "h2", "h3"].map((tag) =>
          Number.parseFloat(getComputedStyle(findElement(tag)).fontSize),
        ),
        checkboxDifference: Math.abs(
          (rect.top + rect.bottom) / 2 - (firstLine.top + firstLine.bottom) / 2,
        ),
        checkboxSquare: Math.abs(rect.width - rect.height),
        checkboxTarget: Math.min(rect.width, rect.height),
        checkboxVisual: Number.parseFloat(getComputedStyle(checkbox, "::before").width),
        codeWrap: getComputedStyle(findElement("code", pre)).whiteSpace,
        codeScrollable: pre.scrollWidth > pre.clientWidth,
        border: getComputedStyle(cell).borderTopColor,
        lineColor: getComputedStyle(findElement(".app", document))
          .getPropertyValue("--line")
          .trim(),
      };
    });
    expect(metrics.font).toBeGreaterThanOrEqual(14);
    expect(metrics.line).toBeGreaterThanOrEqual(metrics.font * 1.7);
    expect(metrics.headings[0]).toBeGreaterThan(metrics.headings[1]);
    expect(metrics.headings[1]).toBeGreaterThan(metrics.headings[2]);
    expect(metrics.headings[2]).toBeGreaterThan(metrics.font);
    expect(metrics.checkboxDifference).toBeLessThan(3);
    expect(metrics.checkboxSquare).toBeLessThan(1);
    expect(metrics.checkboxTarget).toBeGreaterThanOrEqual(24);
    expect(metrics.checkboxVisual).toBe(16);
    await expect(page.getByRole("checkbox", { name: "完了のタスク", exact: true })).toBeChecked();
    await expect(page.getByRole("checkbox", { name: /^長いタスクの本文/ })).not.toBeChecked();
    expect(metrics.codeWrap).toBe("pre");
    expect(metrics.codeScrollable).toBe(true);
    const expectedBorder = await page.evaluate((value) => {
      const element = document.createElement("div");
      element.style.color = value;
      document.body.appendChild(element);
      const color = getComputedStyle(element).color;
      element.remove();
      return color;
    }, metrics.lineColor);
    expect(metrics.border).toBe(expectedBorder);
    await expect(
      page.locator(
        '.bn-editor [data-content-type="checkListItem"][data-checked="true"] .bn-inline-content',
      ),
    ).toHaveCSS("text-decoration-line", "line-through");
    await expect(page.getByRole("link", { name: "参考リンク", exact: true })).toHaveCSS(
      "text-decoration-line",
      "underline",
    );
  });
}
for (const width of [320, 390, 768]) {
  test.describe(`画面幅${width}px`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: width < 760, hasTouch: width < 760 });
    test(`幅${width}pxでも表・画像・挿入メニューが画面を押し広げない`, async ({ page }) => {
      await openSample(page);
      await expectTextInsideBlocks(page);
      await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
      await page.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
      await expectTextInsideBlocks(page);
      const bounds = await page.evaluate(() => ({
        width: innerWidth,
        document: document.documentElement.scrollWidth,
      }));
      expect(bounds.document).toBeLessThanOrEqual(bounds.width);
      const paragraph = page
        .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
        .first();
      await selectSampleText(page);
      const toolbar = page.locator(".bn-formatting-toolbar");
      await expect(toolbar).toBeVisible();
      await expect(toolbar).not.toHaveCSS("overflow-x", "scroll");
      await expect(toolbar).not.toHaveCSS("overflow-y", "scroll");
      await page.getByRole("button", { name: "色", exact: true }).click();
      const colors = page.locator(".bn-color-picker-dropdown");
      await expect(colors).toBeVisible();
      await expect(colors).not.toHaveCSS("overflow-x", "scroll");
      expect(await colors.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      await colors.getByRole("menuitem", { name: "ピンク" }).last().click();
      await expect(
        paragraph.locator('[data-style-type="backgroundColor"][data-value="pink"]:visible'),
      ).toHaveText("太字");
      await page.keyboard.press("Escape");
      const wrapper = page.locator(".bn-editor .tableWrapper");
      expect(
        await wrapper.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
          return element.scrollLeft;
        }),
      ).toBeGreaterThan(0);
      const image = await page.locator(".bn-editor img").boundingBox();
      expect(requireValue(image).x).toBeGreaterThanOrEqual(0);
      expect(requireValue(image).x + requireValue(image).width).toBeLessThanOrEqual(width);
      const last = page
        .locator('.bn-editor [data-content-type="paragraph"] .bn-inline-content')
        .last();
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/");
      const menu = page.getByRole("listbox");
      await expect(menu).toBeVisible();
      await expect(menu).not.toHaveCSS("overflow-x", "scroll");
      expect(await menu.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
        true,
      );
      const menuBounds = await menu.boundingBox();
      expect(requireValue(menuBounds).x).toBeGreaterThanOrEqual(0);
      expect(requireValue(menuBounds).x + requireValue(menuBounds).width).toBeLessThanOrEqual(
        width,
      );
      expect(requireValue(menuBounds).y).toBeGreaterThanOrEqual(0);
      expect(requireValue(menuBounds).y + requireValue(menuBounds).height).toBeLessThanOrEqual(844);
      await expect(page.getByRole("option", { name: /^見出し 1/ })).toBeVisible();
      await page.keyboard.press("Escape");
    });
  });
}
