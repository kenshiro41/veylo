import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import {
  addBlankPage,
  openSettings,
  prepareSavedSample,
  seedPageConflict,
  waitForSavedRevision,
} from "../fixtures/browser/ui-regression.fixture";
import { createVaultOnPage, unlockWithRecovery } from "../fixtures/browser/veylo.fixture";
import { verifyVisualEnvironment } from "./ui-visual-environment.fixture";

// Keep independent snapshots in one worker without skipping later cases after a failure.
test.describe.configure({ mode: "default" });

test.use({
  serviceWorkers: "block",
  reducedMotion: "reduce",
  locale: "ja-JP",
  timezoneId: "Asia/Tokyo",
  deviceScaleFactor: 1,
});

test.beforeAll(({ browser }, info) => {
  verifyVisualEnvironment(browser.version(), info.config.updateSnapshots === "all");
});

async function decodeBrandIcon(page: Page) {
  await page.locator('img[src="/icon.svg"]').evaluate((image: HTMLImageElement) => image.decode());
}

async function screenshot(page: Page, name: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo(0, 0);
  });
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(name, {
    animations: "disabled",
    caret: "hide",
    scale: "css",
    maxDiffPixels: 0,
  });
}

async function initVisualPage(page: Page, theme: "light" | "dark") {
  await page.clock.setFixedTime(new Date("2026-01-15T03:00:00.000Z"));
  await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
}

async function openSidebarIfMobile(page: Page, mobile: boolean) {
  if (!mobile) return;
  const menu = page.getByRole("button", { name: "メニュー", exact: true });
  await menu.click();
  await expect(page.getByRole("dialog", { name: "サイドバー" })).toBeVisible();
}

async function captureOfflineSnapshot(
  page: Page,
  context: BrowserContext,
  layout: "desktop" | "mobile",
  theme: "light" | "dark",
) {
  await context.setOffline(true);
  try {
    if (layout === "mobile") {
      const status = page.getByRole("button", {
        name: "同期ステータス（オフライン）",
        exact: true,
      });
      await expect(status).toBeVisible();
      await status.click();
      await expect(
        page
          .getByRole("dialog", { name: "同期ステータス" })
          .getByText("オフライン", { exact: true }),
      ).toBeVisible();
    } else {
      await expect(page.getByRole("button", { name: "オフライン", exact: true })).toBeVisible();
    }
    await screenshot(page, `offline-${layout}-${theme}.png`);
    if (layout === "mobile") await page.keyboard.press("Escape");
  } finally {
    await context.setOffline(false);
  }
}

async function openTrashWithDeletedSample(page: Page, mobile: boolean) {
  const created = await addBlankPage(page);
  const title = page.getByLabel("ページタイトル");
  await title.fill("削除済みの検証メモ");
  await title.blur();
  await waitForSavedRevision(page, created.pageId, created.revisionId);
  await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await page
    .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
    .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
    .click();
  await expect(title).toHaveValue("デザイン検証用メモ");
  await openSidebarIfMobile(page, mobile);
  await page.getByRole("button", { name: "ゴミ箱", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "ゴミ箱", exact: true });
  await expect(dialog.getByTestId("trash-view")).toBeVisible();
  await expect(dialog.getByText("削除済みの検証メモ")).toBeVisible();
  return dialog;
}

async function openConflictDialog(page: Page, mobile: boolean) {
  if (mobile) {
    await page.getByTestId("sync-status-button").click();
  }
  await page.getByRole("button", { name: "1件の競合", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "編集内容を確認", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("region", { name: "この端末" })).toContainText(
    "この端末の比較用本文",
  );
  await expect(dialog.getByRole("region", { name: "別の端末" })).toContainText(
    "別端末の比較用本文",
  );
  return dialog;
}

for (const layout of ["desktop", "mobile"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${layout} ${theme}`, () => {
      test.use({
        viewport: layout === "desktop" ? { width: 1280, height: 900 } : { width: 390, height: 844 },
        isMobile: layout === "mobile",
        hasTouch: layout === "mobile",
        colorScheme: theme,
      });

      test("初期画面と編集・ロック・クイックオープン・オフラインの視覚回帰", async ({
        page,
        context,
      }) => {
        await initVisualPage(page, theme);
        await page.goto("/");
        await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
        await decodeBrandIcon(page);
        await screenshot(page, `gate-${layout}-${theme}.png`);

        await createVaultOnPage(page);
        await prepareSavedSample(page, layout === "mobile");
        await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
        await screenshot(page, `editor-${layout}-${theme}.png`);

        await page.getByRole("button", { name: "ページをロック", exact: true }).click();
        await expect(page.getByTestId("page-lock-badge")).toBeVisible();
        await expect(page.getByLabel("ページ本文")).toHaveAttribute("contenteditable", "false");
        await screenshot(page, `locked-editor-${layout}-${theme}.png`);

        await page.getByRole("button", { name: "ページのロックを解除", exact: true }).click();
        await expect(page.getByTestId("page-lock-badge")).toHaveCount(0);

        await page.keyboard.press("Control+k");
        const quickOpen = page.getByRole("dialog", { name: "ページへ移動", exact: true });
        await expect(quickOpen).toBeVisible();
        await expect(quickOpen.getByRole("option", { name: /デザイン検証用メモ/ })).toBeVisible();
        await screenshot(page, `quick-open-${layout}-${theme}.png`);
        await page.keyboard.press("Escape");
        await expect(quickOpen).toBeHidden();

        await captureOfflineSnapshot(page, context, layout, theme);
      });

      test("設定・履歴・ゴミ箱・ロック解除・復旧エラーの視覚回帰", async ({ page }) => {
        await initVisualPage(page, theme);
        await page.goto("/");
        await createVaultOnPage(page);
        await prepareSavedSample(page, layout === "mobile");

        const settings = await openSettings(page);
        const securityTab = settings.getByRole("tab", { name: "セキュリティと復旧", exact: true });
        await securityTab.click();
        await expect(securityTab).toHaveAttribute("aria-selected", "true");
        await expect(
          settings.getByRole("combobox", { name: "自動ロックまでの時間", exact: true }),
        ).toBeVisible();
        await screenshot(page, `settings-${layout}-${theme}.png`);
        await page.keyboard.press("Escape");
        await expect(settings).toBeHidden();

        await page.getByRole("button", { name: "変更履歴", exact: true }).click();
        const historyDialog = page.getByRole("dialog", { name: "変更履歴", exact: true });
        await expect(historyDialog).toBeVisible();
        await expect(historyDialog.getByText("履歴を読み込んでいます…")).toBeHidden();
        await historyDialog
          .getByRole("button", { name: /内容を確認/ })
          .first()
          .click();
        await expect(historyDialog.getByRole("region", { name: "本文" })).toBeVisible();
        await screenshot(page, `history-${layout}-${theme}.png`);
        await page.keyboard.press("Escape");
        await expect(historyDialog).toBeHidden();

        const trashDialog = await openTrashWithDeletedSample(page, layout === "mobile");
        await screenshot(page, `trash-${layout}-${theme}.png`);
        await page.keyboard.press("Escape");
        await expect(trashDialog).toBeHidden();

        await openSidebarIfMobile(page, layout === "mobile");
        await page.getByRole("button", { name: "ロック", exact: true }).click();
        await expect(
          page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
        ).toBeVisible();
        await decodeBrandIcon(page);
        await screenshot(page, `unlock-${layout}-${theme}.png`);

        await unlockWithRecovery(page, "invalid-recovery-key");
        const alert = page.getByRole("alert");
        await expect(alert).toBeVisible();
        await expect
          .poll(() => alert.evaluate((element) => element.matches(":popover-open")))
          .toBe(true);
        await screenshot(page, `recovery-error-${layout}-${theme}.png`);
      });

      test("競合比較ダイアログと404画面の視覚回帰", async ({ page }) => {
        await initVisualPage(page, theme);
        await page.goto("/");
        await createVaultOnPage(page);
        await seedPageConflict(page, {
          remoteTitle: "別端末の比較用メモ",
          remoteBody: "別端末の比較用本文",
          localTitle: "この端末の比較用メモ",
          localBody: "この端末の比較用本文",
        });
        await openConflictDialog(page, layout === "mobile");
        await screenshot(page, `conflicts-${layout}-${theme}.png`);

        await page.goto("/missing-route");
        await expect(
          page.getByRole("heading", { name: "ページが見つかりません", exact: true }),
        ).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
        await decodeBrandIcon(page);
        await screenshot(page, `not-found-${layout}-${theme}.png`);
      });
    });
  }
}
