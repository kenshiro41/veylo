import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import {
  createVault,
  registerFixtureHooks,
  unlockPasskey,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("PCでCtrl+Fページ内検索・前後移動・Escape復帰・ページ切替/ロック時破棄とモーダル非競合が成立する", async ({
  page,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();

  const title = page.getByLabel("ページタイトル");
  await title.fill("暗号化設計ノート");
  const editor = page.getByRole("textbox", { name: "ページ本文" });
  await editor.click();
  await page.keyboard.type("最初の暗号化ブロック");
  await page.keyboard.press("Enter");
  await page.keyboard.type("次の暗号化ブロック");

  // Open via Ctrl+F
  await page.keyboard.press("Control+f");
  const searchInput = page.getByRole("searchbox", { name: "ページ内を検索" });
  await expect(searchInput).toBeVisible();
  await expect(searchInput).toBeFocused();

  await searchInput.fill("暗号化");
  const bar = page.getByTestId("document-search");
  await expect(bar).toHaveAttribute("data-search-total", "3");
  await expect(bar).toHaveAttribute("data-search-index", "1");

  // Accessibility check while search bar is open
  const a11y = await new AxeBuilder({ page })
    .include('[data-testid="document-search"]')
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(a11y.violations).toEqual([]);

  // Navigate with Enter / Shift+Enter on input, then Next button, then Escape from button
  await page.keyboard.press("Enter");
  await expect(bar).toHaveAttribute("data-search-index", "2");
  await page.keyboard.press("Shift+Enter");
  await expect(bar).toHaveAttribute("data-search-index", "1");
  await page.getByRole("button", { name: "次の一致へ" }).click();
  await expect(bar).toHaveAttribute("data-search-index", "2");

  // Close with Escape (even while focus is on the Next button)
  await page.keyboard.press("Escape");
  await expect(bar).toBeHidden();

  // Reopen, create/switch page -> search state must be discarded
  await page.getByRole("button", { name: "ページ内を検索" }).click();
  await expect(searchInput).toBeVisible();
  await searchInput.fill("暗号化");
  await expect(bar).toHaveAttribute("data-search-total", "3");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await expect(bar).toBeHidden();

  // Lock & unlock -> search state must be discarded
  await page.getByRole("button", { name: "ページ内を検索" }).click();
  await searchInput.fill("テスト");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(bar).toBeHidden();

  // Modal dialog open -> Ctrl+F must not open document search bar
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Control+f");
  await expect(bar).toBeHidden();
});

test.describe("モバイルでのページ内検索", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("明示的な起動ボタンから検索・移動・終了できる", async ({ page }) => {
    await createVault(page);

    const title = page.getByLabel("ページタイトル");
    await title.fill("モバイル対象語テスト");
    const editor = page.getByRole("textbox", { name: "ページ本文" });
    await editor.click();
    await page.keyboard.type("モバイル本文のモバイル対象語");

    const trigger = page.getByRole("button", { name: "ページ内を検索" });
    await trigger.click();

    const searchInput = page.getByRole("searchbox", { name: "ページ内を検索" });
    await expect(searchInput).toBeVisible();
    await searchInput.fill("モバイル対象語");

    const bar = page.getByTestId("document-search");
    await expect(bar).toHaveAttribute("data-search-total", "2");
    await expect(bar).toHaveAttribute("data-search-index", "1");

    await page.getByRole("button", { name: "次の一致へ" }).click();
    await expect(bar).toHaveAttribute("data-search-index", "2");

    await page.getByRole("button", { name: "ページ内検索を閉じる" }).click();
    await expect(bar).toBeHidden();
    await expect(trigger).toBeFocused();
  });
});
