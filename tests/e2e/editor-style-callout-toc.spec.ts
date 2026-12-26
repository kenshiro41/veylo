import { expect, test } from "@playwright/test";
import { openSample } from "./editor-style.fixture";

for (const theme of ["light", "dark"] as const) {
  test.describe(`コールアウト・目次ブロック (${theme})`, () => {
    test("スラッシュメニューで挿入し、種類切替・見出し追従・ジャンプができる", async ({ page }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await openSample(page);
      const editor = page.getByLabel("ページ本文");
      const last = editor.getByText("最後の段落", { exact: true });
      await last.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Enter");

      await page.keyboard.type("/コールアウト");
      const slashMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
      await expect(slashMenu).toBeVisible();
      await slashMenu.getByRole("option", { name: /コールアウト/ }).click();

      const callout = editor.locator('aside.bn-callout[data-callout-variant="info"]').first();
      await expect(callout).toBeVisible();
      await page.keyboard.type("重要な注意点です");
      await expect(callout).toContainText("重要な注意点です");

      const variantBtn = callout.locator(".bn-callout-variant-button");
      await variantBtn.click();
      await expect(editor.locator('aside.bn-callout[data-callout-variant="tip"]')).toBeVisible();
      await expect(editor.locator(".bn-callout-badge").first()).toHaveText("ヒント");

      await page.keyboard.press("End");
      await page.keyboard.press("Enter");
      await page.keyboard.type("/もくじ");
      await expect(slashMenu).toBeVisible();
      await slashMenu.getByRole("option", { name: /目次/ }).click();

      const toc = editor.locator("nav.bn-toc").first();
      await expect(toc).toBeVisible();
      const firstHeadingBtn = toc.getByRole("button", { name: /大きな見出し/ }).first();
      await expect(firstHeadingBtn).toBeVisible();
      await firstHeadingBtn.click();
      await expect
        .poll(async () => {
          const box = await editor.getByRole("heading", { name: "大きな見出し" }).boundingBox();
          return box ? box.y : -9999;
        })
        .toBeGreaterThanOrEqual(-4);
    });
  });
}

test.describe("モバイルのコールアウト・目次タッチ領域44px", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("モバイル追加ドックから挿入でき、切替ボタンと目次項目が44px以上を満たす", async ({
    page,
  }) => {
    await openSample(page);
    const editor = page.getByLabel("ページ本文");
    await editor.getByText("最後の段落", { exact: true }).tap();
    const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
    await expect(dock).toBeVisible();

    await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    const insertMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await insertMenu.getByRole("option", { name: /コールアウト/ }).tap();

    const variantBtn = editor.locator(".bn-callout-variant-button").first();
    await expect(variantBtn).toBeVisible();
    const calloutBox = await variantBtn.boundingBox();
    expect(calloutBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);

    await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
    await page
      .getByRole("listbox", { name: "ブロックを挿入", exact: true })
      .getByRole("option", { name: /目次/ })
      .tap();
    const tocLink = editor.locator(".bn-toc-link").first();
    await expect(tocLink).toBeVisible();
    const tocBox = await tocLink.boundingBox();
    expect(tocBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
  });
});
