import { type Page, type Locator, test, expect } from "@playwright/test";
import { requireValue } from "../fixtures/required";
import { createVault, chooseLocalVault } from "./veylo.fixture";
async function expectContentFits(locator: Locator) {
  const metrics = await locator.evaluate((element) => ({
    width: element.clientWidth,
    content: element.scrollWidth,
  }));
  expect(metrics.content).toBeLessThanOrEqual(metrics.width + 1);
}
for (const width of [320, 390, 768, 960, 1024, 1440, 1920]) {
  test.describe(`レスポンシブUI ${width}px`, () => {
    test.use({
      viewport: { width, height: 844 },
      isMobile: width <= 600,
      hasTouch: width <= 960,
      reducedMotion: "reduce",
    });
    test("文字・余白を保ち、本文・メニュー・設定が画面内で操作できる", async ({ page }) => {
      await page.goto("/");
      await expectContentFits(page.locator("html"));
      await chooseLocalVault(page);
      await expect(page.getByLabel("マスターパスワード", { exact: true })).toHaveCSS(
        "font-size",
        "16px",
      );
      expect(
        requireValue(await page.getByLabel("マスターパスワード", { exact: true }).boundingBox())
          .height,
      ).toBeGreaterThanOrEqual(44);
      const password = "responsive interface test password";
      await page.getByLabel("マスターパスワード", { exact: true }).fill(password);
      await page.getByLabel("マスターパスワード（確認）").fill(password);
      await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
      await expectContentFits(page.locator(".modal > div:first-child"));
      await page.getByRole("button", { name: "安全な場所に保管しました" }).click();
      const editor = page.locator(".bn-editor");
      await expect(editor).toBeVisible();
      const title = page.getByLabel("ページタイトル");
      await title.fill("画面幅が変わっても読みやすい長いページタイトル".repeat(3));
      await expect(title).toHaveCSS(
        "font-family",
        await editor.evaluate((element) => getComputedStyle(element).fontFamily),
      );
      if (width <= 600) await expect(page.locator(".document")).toHaveCSS("padding-inline", "12px");
      for (const selector of [
        "html",
        ".workspace",
        ".main",
        ".topbar",
        ".document",
        ".property-row",
      ]) {
        for (const element of await page.locator(selector).all()) await expectContentFits(element);
      }
      await expect(editor).toHaveCSS("font-size", "16px");
      for (const label of await page.locator(".property-label").all())
        await expect(label).toHaveCSS("font-size", "14px");
      if (width <= 960) {
        await expect(page.locator(".sidebar")).toBeHidden();
        await page.getByRole("button", { name: "メニュー", exact: true }).click();
      }
      await expect(page.locator(".sidebar")).toBeVisible();
      await checkSettingsInShortViewport(page, width);
      if (width <= 960) await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
      await expect(page.locator(".app")).toHaveClass(/dark/);
      await expectContentFits(page.locator(".main"));
      if (width <= 960) {
        // The drawer remains usable even when fixed sections cannot fit vertically.
        await page.getByRole("button", { name: "ロック", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "保管庫を開く", exact: true }),
        ).toBeVisible();
      } else {
        const headerY = requireValue(await page.locator(".topbar").boundingBox()).y;
        await page.locator(".document-footer").scrollIntoViewIfNeeded();
        expect(await page.evaluate(() => document.documentElement.scrollTop)).toBeGreaterThan(0);
        expect(requireValue(await page.locator(".topbar").boundingBox()).y).toBeCloseTo(headerY, 0);
        expect(requireValue(await page.locator(".sidebar").boundingBox()).y).toBeCloseTo(0, 0);
      }
    });
  });
}

test.describe("スマートフォンのヘッダー", () => {
  test.use({ viewport: { width: 320, height: 844 }, isMobile: true, hasTouch: true });

  test("同期ラベルをタップで開き、メニューをキーボードで閉じられる", async ({ page, context }) => {
    await createVault(page);
    const topbar = page.locator(".topbar");
    const sync = topbar.getByRole("button", { name: /^同期ステータス/ });
    const menu = topbar.getByRole("button", { name: "メニュー", exact: true });
    const syncBounds = requireValue(await sync.boundingBox());
    expect(syncBounds.y).toBeCloseTo(requireValue(await menu.boundingBox()).y, 0);
    expect(syncBounds.width).toBeGreaterThanOrEqual(44);
    expect(syncBounds.x + syncBounds.width).toBeGreaterThan(300);
    await expect(sync).toHaveText("");
    await context.setOffline(true);
    await expect(sync).toHaveAccessibleName("同期ステータス（オフライン）");
    await sync.tap();
    const status = page.getByRole("dialog", { name: "同期ステータス" });
    await expect(status.getByText("オフライン", { exact: true })).toBeVisible();
    await page.getByLabel("ページタイトル").tap();
    await expect(status).toBeHidden();
    await menu.press("Enter");
    await expect(page.getByRole("button", { name: "メニューを閉じる" })).toBeFocused();
    await expect(page.locator(".main")).toHaveAttribute("inert", "");
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    const sidebar = page.locator(".sidebar");
    await expect(sidebar).toBeHidden();
    await expect(page.locator(".main")).not.toHaveAttribute("inert", "");
    await menu.tap();
    await expect(sidebar).toBeVisible();
    await page.getByRole("button", { name: "メニューを閉じる", exact: true }).tap();
    await expect(sidebar).toBeHidden();
    await menu.tap();
    await page
      .getByRole("navigation", { name: "ページ一覧" })
      .getByRole("button", { name: /使い方/ })
      .tap();
    await expect(sidebar).toBeHidden();
    const title = page.getByLabel("ページタイトル");
    await title.fill("モバイルで編集できる");
    await expect(title).toHaveValue("モバイルで編集できる");
  });
});

for (const hasTouch of [false, true]) {
  test.describe(hasTouch ? "ドロップダウン（タッチ）" : "ドロップダウン（マウス）", () => {
    test.use({
      hasTouch,
      viewport: { width: hasTouch ? 390 : 1440, height: 900 },
      reducedMotion: "reduce",
    });
    test("検索欄と選択肢の寸法が入力前後で揃う", async ({ page }) => {
      await createVault(page);
      await checkDropdownSize(page, "タグ", "検索・新規追加（カンマ区切り可）", "はじめに");
      await checkDropdownSize(page, /^親ページ /, "親ページを検索", "なし");
      if (hasTouch) await page.getByRole("button", { name: "メニュー", exact: true }).click();
      await checkDropdownSize(page, /^ワークスペースを切り替え/, "ワークスペースを検索", "マイ");
      await expect(page.locator(".sidebar-search")).not.toContainText("⌕");
    });
  });
}

async function checkDropdownSize(
  page: Page,
  trigger: string | RegExp,
  placeholder: string,
  query: string,
) {
  await page.getByRole("button", { name: trigger, exact: true }).press("Enter");
  const input = page.getByPlaceholder(placeholder, { exact: true });
  const searchRow = input.locator("..");
  const option = page.getByRole("option").first();
  await expect(searchRow).not.toHaveCSS("box-shadow", "none");
  for (const text of ["", query]) {
    await input.fill(text);
    await expect(input).toHaveCSS(
      "font-size",
      await option.evaluate((el) => getComputedStyle(el).fontSize),
    );
    await expect(input).toHaveCSS("outline-style", "none");
    const searchBounds = requireValue(await searchRow.boundingBox());
    const optionBounds = requireValue(await option.boundingBox());
    expect(searchBounds.x).toBeCloseTo(optionBounds.x, 0);
    expect(searchBounds.width).toBeCloseTo(optionBounds.width, 0);
    expect(searchBounds.height).toBeCloseTo(optionBounds.height, 0);
  }
  await input.press("Escape");
  await expect(input).toBeHidden();
}

async function checkSettingsInShortViewport(page: Page, width: number) {
  await expectContentFits(page.locator(".sidebar"));
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
  for (const section of [
    "データとバックアップ",
    "ワークスペース",
    "セキュリティと復旧",
    "アカウントと端末",
  ]) {
    await dialog.getByRole("tab", { name: section, exact: true }).click();
    await expectContentFits(dialog.locator(":scope > div:first-child"));
  }
  await dialog.getByRole("tab", { name: "セキュリティと復旧", exact: true }).click();
  await dialog.getByText("詳細設定", { exact: true }).click();
  await page.setViewportSize({ width, height: 420 });
  const scroll = dialog.locator(":scope > div:first-child");
  await expectContentFits(scroll);
  await expect(dialog).toHaveCSS("overflow-y", "hidden");
  await expect(scroll).toHaveCSS("scrollbar-gutter", "stable");
  await expect
    .poll(async () => {
      const bounds = requireValue(await dialog.boundingBox());
      return (
        bounds.x >= 0 &&
        bounds.y >= 0 &&
        bounds.x + bounds.width <= width &&
        bounds.y + bounds.height <= 420
      );
    })
    .toBe(true);
  await dialog.getByLabel("復旧キー", { exact: true }).fill("入力できる");
  expect(await scroll.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
}
