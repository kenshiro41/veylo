import { expect, test } from "@playwright/test";
import { openSample } from "./editor-style.fixture";

for (const theme of ["light", "dark"] as const) {
  test.describe(`コードブロック強化 (${theme})`, () => {
    test("ハイライト装飾・検索付き言語選択・折り返し切替・コピー・Tab/Enter入力が動作する", async ({
      page,
      context,
    }) => {
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await openSample(page);

      const editor = page.getByLabel("ページ本文");
      const codeBlock = editor.locator('[data-content-type="codeBlock"]').first();
      await codeBlock.scrollIntoViewIfNeeded();

      await expect
        .poll(() =>
          page.evaluate(() => {
            const keyword = getComputedStyle(document.documentElement)
              .getPropertyValue("--code-tok-keyword")
              .trim()
              .toLowerCase();
            return {
              keyword,
              hasKeyword: (CSS.highlights.get("veylo-code-keyword")?.size ?? 0) > 0,
              hasString: (CSS.highlights.get("veylo-code-string")?.size ?? 0) > 0,
            };
          }),
        )
        .toEqual({
          keyword: theme === "light" ? "#6b21a8" : "#d8b4fe",
          hasKeyword: true,
          hasString: true,
        });

      const pre = codeBlock.locator("pre.bn-code-pre");
      const overflowsBefore = await pre.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      expect(overflowsBefore).toBe(true);

      await codeBlock.locator(".bn-code-wrap-btn").click();
      await expect(pre).toHaveAttribute("data-code-wrap", "true");
      await expect
        .poll(() => pre.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
        .toBe(true);

      const langTrigger = codeBlock.locator(".bn-code-lang-trigger");
      await langTrigger.click();
      const search = codeBlock.locator(".bn-code-lang-search");
      await expect(search).toBeVisible();
      await search.fill("typescript");
      await search.press("Enter");
      await expect(langTrigger).toContainText("TypeScript");

      const copyBtn = codeBlock.locator(".bn-code-copy-btn");
      await copyBtn.click();
      await expect(copyBtn).toContainText("コピー済み");
      const clipboard = await page.evaluate(() => navigator.clipboard.readText());
      expect(clipboard).toContain("const url =");

      await codeBlock.locator("code").click();
      await expect(page.getByLabel("ページ本文")).toBeFocused();
      await expect
        .poll(() =>
          codeBlock.evaluate((el) => {
            const anchor = window.getSelection()?.anchorNode;
            return anchor !== null && anchor !== undefined && el.contains(anchor);
          }),
        )
        .toBe(true);
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.press("Tab");
      await page.keyboard.type("const extra = 1;");
      await expect(codeBlock.locator("code")).toContainText("const extra = 1;");
    });
  });
}

for (const width of [320, 390] as const) {
  test.describe(`コードブロック狭幅レイアウト (${width}px)`, () => {
    test.use({ viewport: { width, height: 844 }, isMobile: true, hasTouch: true });

    test("ヘッダー操作が画面外にはみ出さず折り返しで横スクロールを解消できる", async ({ page }) => {
      await openSample(page);
      const codeBlock = page
        .getByLabel("ページ本文")
        .locator('[data-content-type="codeBlock"]')
        .first();
      await codeBlock.scrollIntoViewIfNeeded();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
      ).toBe(true);
      await codeBlock.locator(".bn-code-wrap-btn").tap();
      await expect(codeBlock.locator("pre.bn-code-pre")).toHaveAttribute("data-code-wrap", "true");
      await expect
        .poll(() =>
          codeBlock
            .locator("pre.bn-code-pre")
            .evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        )
        .toBe(true);
    });
  });
}
