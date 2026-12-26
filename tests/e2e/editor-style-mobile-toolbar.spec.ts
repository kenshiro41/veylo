import { expect, test } from "@playwright/test";
import { openSample, selectSampleText } from "./editor-style.fixture";

for (const layout of [
  { name: "320px", width: 320, height: 844, isMobile: true, hasTouch: true },
  { name: "390px", width: 390, height: 844, isMobile: true, hasTouch: true },
  { name: "768px", width: 768, height: 1024, isMobile: false, hasTouch: true },
] as const) {
  test.describe(`モバイル・タブレット専用ツールバー (${layout.name})`, () => {
    test.use({
      viewport: { width: layout.width, height: layout.height },
      isMobile: layout.isMobile,
      hasTouch: layout.hasTouch,
    });

    test("フォーカス時の下部ドックとブロック操作メニューで編集・Undo・非破壊キャンセルができる", async ({
      page,
    }) => {
      await openSample(page);
      const editor = page.getByLabel("ページ本文");
      const last = editor.getByText("最後の段落", { exact: true });
      await last.click();
      await page.keyboard.press("End");

      const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
      await expect(dock).toBeVisible();
      expect(await dock.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

      const initialCount = await editor.locator(".bn-block-content").count();
      await dock.getByRole("button", { name: "ブロックを追加", exact: true }).click();
      const insertMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
      await expect(insertMenu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(insertMenu).toBeHidden();
      expect(await editor.locator(".bn-block-content").count()).toBe(initialCount);

      await dock.getByRole("button", { name: "チェックリスト", exact: true }).click();
      await expect(editor.getByRole("checkbox", { name: "最後の段落", exact: true })).toBeVisible();
      await dock.getByRole("button", { name: "元に戻す", exact: true }).click();
      await expect(editor.getByRole("checkbox", { name: "最後の段落", exact: true })).toHaveCount(
        0,
      );
      await dock.getByRole("button", { name: "やり直す", exact: true }).click();
      await expect(editor.getByRole("checkbox", { name: "最後の段落", exact: true })).toBeVisible();
      await dock.getByRole("button", { name: "元に戻す", exact: true }).click();

      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      const menu = page.getByRole("menu");
      await expect(menu).toBeVisible();
      expect(
        await menu.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= window.innerWidth + 1;
        }),
      ).toBe(true);
      await menu.getByRole("menuitem", { name: "種類を変更", exact: true }).click();
      await menu.getByRole("menuitem", { name: "見出し 2", exact: true }).click();
      await expect(editor.getByRole("heading", { name: "最後の段落", exact: true })).toBeVisible();

      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      await page.getByRole("menu").getByRole("menuitem", { name: "複製", exact: true }).click();
      await expect(editor.getByRole("heading", { name: "最後の段落", exact: true })).toHaveCount(2);
      await page.keyboard.type("2");
      const movedHeading = editor.getByRole("heading", { name: "最後の段落2", exact: true });
      const originalHeading = editor.getByRole("heading", { name: "最後の段落", exact: true });
      await expect(movedHeading).toBeVisible();
      await expect(originalHeading).toBeVisible();

      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      await page.getByRole("menu").getByRole("menuitem", { name: "上へ移動", exact: true }).click();
      await expect
        .poll(() =>
          editor.evaluate((el) => {
            const headings = Array.from(el.querySelectorAll("h2")).map((h) => h.textContent.trim());
            const movedIdx = headings.indexOf("最後の段落2");
            const origIdx = headings.indexOf("最後の段落");
            return movedIdx >= 0 && origIdx >= 0 && movedIdx < origIdx;
          }),
        )
        .toBe(true);
      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      await page
        .getByRole("menu")
        .getByRole("menuitem", { name: "インデント増", exact: true })
        .click();
      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      await page
        .getByRole("menu")
        .getByRole("menuitem", { name: "インデント減", exact: true })
        .click();
      await dock.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }).click();
      await page.getByRole("menu").getByRole("menuitem", { name: "削除", exact: true }).click();
      await expect(movedHeading).toHaveCount(0);
      await expect(originalHeading).toHaveCount(1);
    });
  });
}

test.describe("モバイル・タブレットの両テーマ・選択中・オフライン契約", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  for (const theme of ["light", "dark"] as const) {
    test(`選択モードと下部ドックが${theme}テーマを継承する`, async ({ page }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await openSample(page);
      const expectedBg = theme === "dark" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)";
      await selectSampleText(page);
      const selectionToolbar = page.locator(".bn-formatting-toolbar");
      await expect(selectionToolbar).toBeVisible();
      await expect(selectionToolbar).toHaveCSS("background-color", expectedBg);
      await expect(
        selectionToolbar.getByRole("button", { name: "太字", exact: true }),
      ).toBeVisible();
      await expect(
        selectionToolbar.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }),
      ).toBeVisible();

      await page.keyboard.press("Escape");
      await page.getByText("最後の段落", { exact: true }).tap();
      const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
      await expect(dock).toBeVisible();
      await expect(dock.locator(".bn-toolbar")).toHaveCSS("background-color", expectedBg);
    });
  }

  test("オフラインでもモバイルツールバーで編集・チェックリスト化・Undoできる", async ({
    page,
    context,
  }) => {
    await openSample(page);
    await context.setOffline(true);
    try {
      const editor = page.getByLabel("ページ本文");
      await editor.getByText("最後の段落", { exact: true }).tap();
      const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
      await expect(dock).toBeVisible();
      await dock.getByRole("button", { name: "チェックリスト", exact: true }).tap();
      await expect(editor.getByRole("checkbox", { name: "最後の段落", exact: true })).toBeVisible();
      await dock.getByRole("button", { name: "元に戻す", exact: true }).tap();
      await expect(editor.getByRole("checkbox", { name: "最後の段落", exact: true })).toHaveCount(
        0,
      );
    } finally {
      await context.setOffline(false);
    }
  });
});

test.describe("ソフトキーボード表示中のモバイルツールバー", () => {
  test.use({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });

  test("ソフトキーボード表示中はキーボード上端ツールバーに統一され、閉じると下部ドックへ切り替わる", async ({
    page,
  }) => {
    await openSample(page);
    const editor = page.getByLabel("ページ本文");
    await editor.getByText("最後の段落", { exact: true }).tap();
    const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
    await expect(dock).toBeVisible();

    await page.setViewportSize({ width: 320, height: 480 });
    const keyboardToolbar = page.locator(".bn-mobile-formatting-toolbar");
    await expect(keyboardToolbar).toBeVisible();
    await expect(dock).toBeHidden();
    await expect(
      keyboardToolbar.getByRole("button", { name: "ブロック操作・その他の装飾", exact: true }),
    ).toBeVisible();

    await page.setViewportSize({ width: 320, height: 844 });
    await expect(keyboardToolbar).toBeHidden();
    await expect(dock).toBeVisible();
  });
});
