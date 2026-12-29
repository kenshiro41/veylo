import { AxeBuilder } from "@axe-core/playwright";
import { type Page, type TestInfo, expect, test } from "@playwright/test";
import { openSettings, seedPageConflict } from "../fixtures/browser/ui-regression.fixture";
import {
  createVault,
  createVaultOnPage,
  unlockWithRecovery,
} from "../fixtures/browser/veylo.fixture";

async function checkAccessibility(
  page: Page,
  info: TestInfo,
  screen: string,
  theme: "light" | "dark",
) {
  await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
  const result = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  await info.attach(screen, {
    body: JSON.stringify({ violations: result.violations, incomplete: result.incomplete }, null, 2),
    contentType: "application/json",
  });
  expect(result.violations, screen).toEqual([]);
}

async function openNotionImport(page: Page) {
  const settings = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
  await settings
    .getByRole("button", { name: "Markdown・Obsidian・Notionからインポート", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Markdown・Obsidian・Notionからインポート",
    exact: true,
  });
  await expect(settings).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute("aria-modal", "true");
  await expect(dialog.getByLabel("Markdown・Obsidian・Notionファイル")).toBeVisible();
  await expect(dialog.or(dialog.locator(":focus")).and(page.locator(":focus"))).toHaveCount(1);
  return dialog;
}

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`アクセシビリティ ${colorScheme}`, () => {
    test.use({ colorScheme, reducedMotion: "reduce" });

    test.beforeEach(async ({ page }) => {
      await page.addInitScript((theme) => localStorage.setItem("veylo-theme", theme), colorScheme);
    });

    test("404画面を検査する", async ({ page }, info) => {
      await page.goto("/missing-route");
      await expect(page.getByRole("heading", { name: "ページが見つかりません" })).toBeVisible();
      await checkAccessibility(page, info, "not-found", colorScheme);
    });

    test("初期画面・入力エラーを検査する", async ({ page }, info) => {
      await page.goto("/");
      await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
      await checkAccessibility(page, info, "gate", colorScheme);
      const recoveryKey = await createVaultOnPage(page);
      await page.getByRole("button", { name: "ロック", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
      ).toBeVisible();
      await unlockWithRecovery(page, "invalid-recovery-key");
      const alert = page.getByRole("alert");
      await expect(alert).toBeVisible();
      await expect(alert).not.toBeEmpty();
      await expect(page.getByLabel("ページタイトル")).toHaveCount(0);
      await checkAccessibility(page, info, "validation-error", colorScheme);
      await page.getByRole("button", { name: "エラーを閉じる", exact: true }).click();
      await expect(alert).toHaveCount(0);
      await page.getByLabel("復旧キー", { exact: true }).fill(recoveryKey);
      await page.getByRole("button", { name: "保管庫を解除", exact: true }).press("Enter");
      await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
    });

    test("モバイルサイドバーから設定へ遷移し、メニューへフォーカスを戻す", async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await createVault(page);
      const menu = page.getByRole("button", { name: "メニュー", exact: true });
      const sidebar = page.getByTestId("sidebar");
      await menu.press("Enter");
      const drawer = page.getByRole("dialog", { name: "サイドバー" });
      await expect(drawer).toBeVisible();
      await checkAccessibility(page, info, "mobile-sidebar", colorScheme);
      await drawer.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
      const settings = page.getByRole("dialog", { name: "設定とセキュリティ" });
      await expect(settings).toBeVisible();
      await expect(settings).toHaveAttribute("aria-modal", "true");
      await expect(sidebar).toBeHidden();
      const focused = page.locator(":focus");
      await expect(settings.or(settings.locator(":focus")).and(focused)).toHaveCount(1);
      await checkAccessibility(page, info, "mobile-settings", colorScheme);
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByLabel("ページタイトル")).toBeEditable();

      await menu.press("Enter");
      await drawer.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
      const notionImport = await openNotionImport(page);
      await expect(sidebar).toBeHidden();
      await checkAccessibility(page, info, "mobile-notion-import", colorScheme);
      await page.keyboard.press("Escape");
      await expect(notionImport).toBeHidden();
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");

      await menu.click();
      await expect(drawer).toBeVisible();
      await drawer.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
      await expect(menu).toBeFocused();
    });

    test("設定ダイアログを開いたまま画面幅を変更しても現在の操作へ復帰する", async ({
      page,
    }, info) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await createVault(page);
      const menu = page.getByRole("button", { name: "メニュー", exact: true });
      const settingsTrigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
      const settings = await openSettings(page);
      await page.setViewportSize({ width: 961, height: 844 });
      await expect(settings).toBeVisible();
      await checkAccessibility(page, info, "resized-desktop-settings", colorScheme);
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(settingsTrigger).toBeFocused();
      await settingsTrigger.press("Enter");
      await expect(settings).toBeVisible();
      await page.setViewportSize({ width: 960, height: 844 });
      await expect(settings).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(settings).toBeHidden();
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
    });

    test("設定からNotionインポートへ遷移し、画面幅に応じた操作へ復帰する", async ({ page }) => {
      await page.setViewportSize({ width: 1024, height: 844 });
      await createVault(page);
      const settingsTrigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
      const menu = page.getByRole("button", { name: "メニュー", exact: true });

      await settingsTrigger.press("Enter");
      const desktopImport = await openNotionImport(page);
      await page.keyboard.press("Escape");
      await expect(desktopImport).toBeHidden();
      await expect(settingsTrigger).toBeFocused();

      await settingsTrigger.press("Enter");
      const resizedImport = await openNotionImport(page);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(page.getByTestId("sidebar")).toHaveAttribute("role", "dialog");
      await expect(page.getByTestId("sidebar")).toBeHidden();
      await expect(resizedImport).toBeVisible();
      await expect(
        resizedImport.or(resizedImport.locator(":focus")).and(page.locator(":focus")),
      ).toHaveCount(1);
      await resizedImport.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(resizedImport).toBeHidden();
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");

      await openSettings(page);
      const mobileImport = await openNotionImport(page);
      await page.setViewportSize({ width: 1024, height: 844 });
      await expect(page.getByTestId("sidebar")).toHaveAttribute("role", "presentation");
      await expect(page.getByTestId("sidebar")).toBeVisible();
      await expect(mobileImport).toBeVisible();
      await expect(
        mobileImport.or(mobileImport.locator(":focus")).and(page.locator(":focus")),
      ).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(mobileImport).toBeHidden();
      await expect(settingsTrigger).toBeFocused();
    });

    test("ワークスペース設定はPCの起点を優先し、非表示時・モバイル時はメニューに復帰する", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1024, height: 844 });
      await createVault(page);
      const trigger = page.getByRole("button", { name: /^ワークスペースを切り替え / });
      const dialog = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
      await trigger.click();
      await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();

      await trigger.click();
      await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
      await expect(dialog).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      const menu = page.getByRole("button", { name: "メニュー", exact: true });
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");

      await menu.click();
      const drawer = page.getByRole("dialog", { name: "サイドバー" });
      await expect(drawer).toBeVisible();
      await drawer.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
      await drawer.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute("aria-modal", "true");
      await expect(page.getByTestId("sidebar")).toBeHidden();
      const focused = page.locator(":focus");
      await expect(dialog.or(dialog.locator(":focus")).and(focused)).toHaveCount(1);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(menu).toBeFocused();
      await expect(menu).toHaveAttribute("aria-expanded", "false");

      await menu.click();
      await expect(drawer).toBeVisible();
      await drawer.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
      await expect(menu).toBeFocused();
    });

    for (const viewport of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      test(`変更履歴の内容確認とフォーカスを検査する ${viewport.width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize(viewport);
        await createVault(page);
        const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
        if (await closeMenu.isVisible()) await closeMenu.click();
        const title = page.getByLabel("ページタイトル");
        await title.fill("履歴の検証用ページ");
        await title.blur();
        const trigger = page.getByRole("button", { name: "変更履歴", exact: true });
        await trigger.press("Enter");
        const dialog = page.getByRole("dialog", { name: "変更履歴", exact: true });
        await dialog
          .getByRole("button", { name: /内容を確認/ })
          .first()
          .click();
        await expect(dialog.getByRole("region", { name: "本文" })).toBeVisible();
        await checkAccessibility(page, info, `history-${viewport.width}`, colorScheme);
        await info.attach(`history-${viewport.width}-${colorScheme}`, {
          body: await dialog.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        });
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
      });

      test(`競合比較の内容確認とフォーカスを検査する ${viewport.width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize(viewport);
        await createVault(page);
        await seedPageConflict(page, {
          remoteTitle: "別端末の比較用メモ",
          remoteBody: "別端末の比較用本文",
          localTitle: "この端末の比較用メモ",
          localBody: "この端末の比較用本文",
        });

        const desktopTrigger = page.getByRole("button", { name: "1件の競合", exact: true });
        const syncTrigger = page.getByTestId("sync-status-button");
        if (viewport.width <= 960) {
          await syncTrigger.press("Enter");
          await page.getByRole("button", { name: "1件の競合", exact: true }).press("Enter");
        } else {
          await desktopTrigger.press("Enter");
        }

        const dialog = page.getByRole("dialog", { name: "編集内容を確認", exact: true });
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("region", { name: "この端末" })).toContainText(
          "この端末の比較用本文",
        );
        await expect(dialog.getByRole("region", { name: "別の端末" })).toContainText(
          "別端末の比較用本文",
        );
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        ).toBe(true);
        await checkAccessibility(page, info, `conflicts-${viewport.width}`, colorScheme);
        await info.attach(`conflicts-${viewport.width}-${colorScheme}`, {
          body: await dialog.screenshot({ animations: "disabled" }),
          contentType: "image/png",
        });

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(viewport.width <= 960 ? syncTrigger : desktopTrigger).toBeFocused();
      });
    }

    test("編集・設定ダイアログ・オフライン状態を検査する", async ({ page, context }, info) => {
      await createVault(page);
      await checkAccessibility(page, info, "editor", colorScheme);
      const title = page.getByRole("textbox", { name: "ページタイトル", exact: true });
      await title.focus();
      await page.keyboard.press("End");
      await expect(title).toBeFocused();
      await expect(title).toHaveCSS("outline-style", "none");
      await expect(title).toHaveCSS(
        "caret-color",
        await title.evaluate((element) => getComputedStyle(element).color),
      );
      const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
      const parent = page.getByRole("button", { name: /^親ページ / });
      await parent.focus();
      await page.keyboard.press("Tab");
      await expect(editor).toBeFocused();
      await expect(editor).toHaveCSS("outline-style", "none");
      await expect(editor).toHaveCSS("border-inline-start-width", "0px");
      await expect
        .poll(() =>
          editor.evaluate((element) => {
            const style = getComputedStyle(element);
            const selection = document.getSelection();
            return (
              style.caretColor === style.color &&
              selection?.isCollapsed === true &&
              element.contains(selection.anchorNode)
            );
          }),
        )
        .toBe(true);
      const lockButton = page.getByRole("button", { name: "ページをロック", exact: true });
      await lockButton.click();
      const unlockButton = page.getByRole("button", { name: "ページのロックを解除", exact: true });
      await expect(unlockButton).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByTestId("page-lock-badge")).toBeVisible();
      await expect(page.getByLabel("ページ本文")).toHaveAttribute("contenteditable", "false");
      await checkAccessibility(page, info, "locked-editor", colorScheme);
      await unlockButton.click();
      await expect(lockButton).toHaveAttribute("aria-pressed", "false");
      const dialog = await openSettings(page);
      await checkAccessibility(page, info, "settings", colorScheme);
      await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(dialog).toBeHidden();
      await context.setOffline(true);
      try {
        const status = page.getByRole("button", { name: "オフライン", exact: true });
        await expect(status).toBeVisible();
        await checkAccessibility(page, info, "offline", colorScheme);
      } finally {
        await context.setOffline(false);
      }
    });

    for (const viewport of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
    ]) {
      test(`クイックページ移動のキーボード操作とフォーカス復帰を検査する ${viewport.width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize(viewport);
        await createVault(page);
        const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
        if (await closeMenu.isVisible()) await closeMenu.click();

        const trigger = page.getByRole("button", { name: "ページへ移動", exact: true });
        await trigger.click();
        const dialog = page.getByRole("dialog", { name: "ページへ移動", exact: true });
        const search = dialog.getByRole("combobox", { name: "移動先のページを検索", exact: true });
        await expect(dialog).toBeVisible();
        await expect(search).toBeFocused();
        await checkAccessibility(page, info, `quick-open-${viewport.width}`, colorScheme);

        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();

        await page.keyboard.press("Control+k");
        await expect(dialog).toBeVisible();
        await expect(search).toBeFocused();
        await search.fill("使い方");
        await page.keyboard.press("Enter");
        await expect(dialog).toBeHidden();
        await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
      });
    }
  });
}

test("設定ダイアログ内で Tab と Shift+Tab が循環し Escape で元の操作に戻る", async ({
  page,
}, info) => {
  await createVault(page);
  const trigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ" });
  await expect(dialog).toBeVisible();
  const close = dialog.getByRole("button", { name: "閉じる", exact: true });
  const last = dialog.getByRole("button", { name: "この端末のデータを削除", exact: true });
  const general = dialog.getByRole("tab", { name: "データとバックアップ", exact: true });
  const importButton = dialog.getByRole("button", {
    name: "Markdown・Obsidian・Notionからインポート",
    exact: true,
  });
  const restore = dialog.getByRole("button", { name: "バックアップから復元", exact: true });
  const recovery = dialog.getByLabel("復旧キーで確認", { exact: true });
  const backup = dialog.getByRole("button", { name: "バックアップを書き出す", exact: true });
  const sidebarWidth = dialog.getByRole("slider", { name: "サイドバーの幅" });
  const persist = dialog.getByRole("button", { name: "永続化を申請", exact: true });
  await expect(persist).toBeVisible();
  const tabOrder = [
    close,
    general,
    importButton,
    restore,
    recovery,
    backup,
    persist,
    sidebarWidth,
    last,
  ];
  const focused = page.locator(":focus");
  const inside = dialog.or(dialog.locator(":focus")).and(focused);
  const initial = dialog
    .or(dialog.getByRole("heading", { name: "設定とセキュリティ", exact: true }))
    .or(close)
    .or(general)
    .or(importButton)
    .or(restore)
    .or(recovery)
    .or(backup);
  try {
    await expect(initial.and(focused)).toHaveCount(1);
  } finally {
    await info.attach("initial-dialog-focus", {
      body: await page.evaluate(() => {
        const element = document.activeElement;
        return JSON.stringify({
          tag: element?.tagName,
          role: element?.getAttribute("role"),
          label: element?.getAttribute("aria-label"),
          id: element?.id,
        });
      }),
      contentType: "application/json",
    });
  }

  for (let step = 0; step < tabOrder.length; step++) {
    if (await close.and(focused).count()) break;
    await page.keyboard.press("Tab");
    await expect(inside).toHaveCount(1);
  }
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  for (const target of tabOrder.slice(1)) {
    await page.keyboard.press("Tab");
    await expect(target).toBeFocused();
  }
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});
