import { Buffer } from "node:buffer";
import { AxeBuilder } from "@axe-core/playwright";
import {
  type CDPSession,
  type Locator,
  type Page,
  type TestInfo,
  expect,
  test,
} from "@playwright/test";
import { openSettings, seedPageConflict } from "../fixtures/browser/ui-regression.fixture";
import {
  chooseLocalVault,
  confirmDeviceApproval,
  copyDeviceApprovalLink,
  createVault,
  createVaultOnPage,
  human,
  newClientContext,
  openDeviceApprovalLink,
  passkey,
  register,
  registerFixtureHooks,
  unlockPasskey,
  unlockWithRecovery,
  waitForEditor,
} from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

async function copyPasskey(
  source: { cdp: CDPSession; authenticatorId: string },
  destination: { cdp: CDPSession; authenticatorId: string },
) {
  const { credentials } = await source.cdp.send("WebAuthn.getCredentials", {
    authenticatorId: source.authenticatorId,
  });
  await destination.cdp.send("WebAuthn.clearCredentials", {
    authenticatorId: destination.authenticatorId,
  });
  for (const credential of credentials) {
    await destination.cdp.send("WebAuthn.addCredential", {
      authenticatorId: destination.authenticatorId,
      credential,
    });
  }
}

async function registerCloudAccount(page: Page) {
  const recovery = await createVault(page);
  await human(page);
  const auth = await passkey(page);
  await register(page, recovery);
  return { recovery, auth };
}

async function openWorkspaceSettingsTab(page: Page) {
  await page.getByRole("button", { name: /^ワークスペースを切り替え / }).click();
  await page.getByRole("button", { name: "ワークスペースの設定", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function waitForWorkspaceMembersSettled(dialog: Locator) {
  await expect(
    dialog.getByRole("button", { name: "メンバー一覧を更新", exact: true }),
  ).toBeEnabled();
}

async function openRecoveryReissueIfAvailable(dialog: Locator) {
  const reissue = dialog.getByRole("button", { name: "復旧キーも再発行する", exact: true });
  if (await reissue.isVisible()) {
    await reissue.click();
    await expect(dialog.getByTestId("new-recovery-key")).toBeVisible();
    await expect(dialog.getByLabel("保管した新しい復旧キー", { exact: true })).toBeVisible();
  }
}

async function openDocumentSearch(page: Page, compact: boolean) {
  if (compact) {
    const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
    if (await closeMenu.isVisible()) await closeMenu.click();
    await page.getByRole("button", { name: "ページ内を検索", exact: true }).click();
    return;
  }
  await page.keyboard.press("Control+f");
}

async function expectToastInFront(toast: Locator) {
  await expect(toast).toBeVisible();
  await expect
    .poll(() =>
      toast.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          element.matches(":popover-open") &&
          element.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
          )
        );
      }),
    )
    .toBe(true);
}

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
      await page.getByRole("button", { name: "ページを追加", exact: true }).click();
      await expect(
        page.getByRole("region", { name: "標準テンプレート", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "empty-page-template-starter", colorScheme);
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

      test(`ショートカット一覧とページアイコン選択を検査する ${viewport.width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize(viewport);
        await createVault(page);
        const icon = page.getByRole("button", { name: "ページアイコンを変更" });
        await icon.focus();
        await page.keyboard.press("Shift+Slash");
        const help = page.getByRole("dialog", { name: "キーボードショートカット" });
        await expect(help).toBeVisible();
        await checkAccessibility(page, info, `shortcuts-${viewport.width}`, colorScheme);
        await page.keyboard.press("Escape");
        await expect(icon).toBeFocused();
        await page.keyboard.press("Enter");
        const search = page.getByRole("combobox", { name: "絵文字を検索" });
        await expect(search).toBeFocused();
        await search.fill("はーぶ");
        await expect(page.getByRole("option", { name: "ハーブ", exact: true })).toBeVisible();
        await checkAccessibility(page, info, `page-icon-${viewport.width}`, colorScheme);
        await page.keyboard.press("Escape");
        await expect(icon).toBeFocused();
      });

      test(`ページ内検索バーのアクセシビリティとフォーカス復帰を検査する ${viewport.width}px`, async ({
        page,
      }, info) => {
        await page.setViewportSize(viewport);
        await createVault(page);
        const title = page.getByLabel("ページタイトル");
        await title.fill("検索対象語タイトル");
        const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
        await editor.click();
        await page.keyboard.press("ControlOrMeta+End");
        await page.keyboard.press("Enter");
        await page.keyboard.type("本文内の検索対象語");

        await openDocumentSearch(page, viewport.width <= 960);
        const searchInput = page.getByRole("searchbox", { name: "ページ内を検索", exact: true });
        await expect(searchInput).toBeVisible();
        await expect(searchInput).toBeFocused();
        await searchInput.fill("検索対象語");
        const bar = page.getByTestId("document-search");
        await expect(bar).toHaveAttribute("data-search-total", "2");
        await expect(bar).toHaveAttribute("data-search-index", "1");
        await checkAccessibility(page, info, `document-search-${viewport.width}`, colorScheme);

        await page.keyboard.press("Escape");
        await expect(bar).toBeHidden();
      });
    }

    test("ゴミ箱の一覧・復元・削除確認ダイアログを検査する", async ({ page }, info) => {
      await createVault(page);
      const rowMenuTrigger = page.getByRole("button", {
        name: "ページ操作メニュー",
        exact: true,
      });
      await rowMenuTrigger.focus();
      await page.keyboard.press("Enter");
      const rowMenu = page.getByRole("menu", { name: "使い方の操作メニュー", exact: true });
      await expect(rowMenu).toBeVisible();
      await checkAccessibility(page, info, "page-tree-row-menu", colorScheme);
      await page.keyboard.press("Escape");
      await expect(rowMenu).toBeHidden();
      await expect(rowMenuTrigger).toBeFocused();

      await page.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
      const deleteDialog = page.getByRole("dialog", {
        name: "このページをゴミ箱へ移動しますか？",
        exact: true,
      });
      await expect(deleteDialog).toBeVisible();
      await expect(deleteDialog).toHaveAttribute("aria-modal", "true");
      await checkAccessibility(page, info, "delete-page-confirm", colorScheme);
      await deleteDialog.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
      await expect(deleteDialog).toBeHidden();

      const trashTrigger = page.getByRole("button", { name: "ゴミ箱", exact: true });
      await trashTrigger.click();
      const trashDialog = page.getByRole("dialog", { name: "ゴミ箱", exact: true });
      await expect(trashDialog.getByTestId("trash-view")).toBeVisible();
      await expect(trashDialog.getByText("使い方")).toBeVisible();
      await checkAccessibility(page, info, "trash-list", colorScheme);

      await trashDialog.getByRole("button", { name: "完全削除", exact: true }).click();
      await expect(trashDialog.getByText(/「使い方」\s*を完全に削除しますか？/)).toBeVisible();
      await expect(
        trashDialog.getByRole("button", { name: "完全に削除する", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "trash-purge-confirm", colorScheme);
      await trashDialog.getByRole("button", { name: "キャンセル", exact: true }).click();
      await expect(trashDialog.getByTestId("trash-view")).toBeVisible();

      await trashDialog.getByRole("button", { name: "復元", exact: true }).click();
      await expect(
        trashDialog.getByText("「使い方」を復元しますか？", { exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "trash-restore-confirm", colorScheme);

      await trashDialog.getByRole("button", { name: "復元する", exact: true }).click();
      await expect(trashDialog.getByText("ゴミ箱は空です", { exact: true })).toBeVisible();
      await checkAccessibility(page, info, "trash-empty", colorScheme);

      await page.keyboard.press("Escape");
      await expect(trashDialog).toBeHidden();
      await expect(trashTrigger).toBeFocused();

      const settings = await openSettings(page);
      await settings.getByRole("button", { name: "この端末のデータを削除", exact: true }).click();
      await expect(settings.getByRole("button", { name: "削除を確定", exact: true })).toBeVisible();
      await checkAccessibility(page, info, "local-data-delete-confirm", colorScheme);
      await settings.getByRole("button", { name: "キャンセル", exact: true }).click();
      await settings.getByRole("button", { name: "閉じる", exact: true }).click();
      await expect(settings).toBeHidden();
    });

    test("端末管理・承認・QRペアリング・失効・復旧キー再発行を検査する", async ({
      page,
      browser,
    }, info) => {
      test.setTimeout(120000);
      const { auth } = await registerCloudAccount(page);
      const second = await newClientContext(browser, { colorScheme, reducedMotion: "reduce" });
      try {
        const newPage = await second.newPage();
        await newPage.addInitScript(
          (theme) => localStorage.setItem("veylo-theme", theme),
          colorScheme,
        );
        await newPage.goto("/");
        await human(newPage);
        const otherAuth = await passkey(newPage);
        await copyPasskey(auth, otherAuth);
        await newPage.getByRole("button", { name: "パスキーで開く", exact: true }).click();
        await expect(
          newPage.getByRole("heading", { name: "この端末を承認する", exact: true }),
        ).toBeVisible();
        await expect(
          newPage.getByRole("img", { name: "新しい端末の承認QRコード", exact: true }),
        ).toBeVisible();
        await newPage.getByText("QRコードを読み取れない場合", { exact: true }).click();
        await expect(
          newPage.getByRole("button", { name: "承認リンクをコピー", exact: true }),
        ).toBeVisible();
        await checkAccessibility(newPage, info, "device-approval-qr", colorScheme);

        const link = await copyDeviceApprovalLink(newPage);
        await copyPasskey(otherAuth, auth);

        const reviewButton = page.getByRole("button", { name: "確認する", exact: true });
        await expect(reviewButton).toBeVisible();
        await reviewButton.click();
        const pendingModal = page.getByRole("dialog", { name: "新しい端末の承認", exact: true });
        await expect(pendingModal).toBeVisible();
        await expect(
          pendingModal.getByRole("button", { name: "承認QRコードを読み取る", exact: true }),
        ).toBeVisible();
        await checkAccessibility(page, info, "device-pending-approval-modal", colorScheme);
        await page.keyboard.press("Escape");
        await expect(pendingModal).toBeHidden();

        const settings = await openSettings(page);
        await settings.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
        await expect(
          settings.getByTestId("device-row").filter({ hasText: "承認待ち" }),
        ).toBeVisible();
        await settings.getByText("別の端末と公開鍵を照合する", { exact: true }).click();
        await settings
          .getByRole("button", { name: "この端末の照合情報を表示", exact: true })
          .click();
        await expect(
          settings.getByRole("textbox", { name: "この端末の照合情報", exact: true }),
        ).toBeVisible();
        await checkAccessibility(page, info, "devices-management", colorScheme);
        await settings.getByRole("button", { name: "閉じる", exact: true }).click();
        await expect(settings).toBeHidden();

        const approvalDialog = await openDeviceApprovalLink(page, link);
        await expect(approvalDialog).toBeVisible();
        await expect(
          approvalDialog.getByRole("button", { name: "この端末を承認", exact: true }),
        ).toBeEnabled();
        await checkAccessibility(page, info, "device-approval-link-dialog", colorScheme);

        await approvalDialog.getByRole("button", { name: "この端末を承認", exact: true }).click();
        const confirmationInput = approvalDialog.getByRole("textbox", {
          name: "承認確認情報",
          exact: true,
        });
        await expect(confirmationInput).toBeVisible();
        const confirmation = await confirmationInput.inputValue();
        expect(confirmation).toBeTruthy();
        await checkAccessibility(page, info, "device-approval-confirmation", colorScheme);
        await approvalDialog.getByRole("button", { name: "閉じる", exact: true }).click();

        await copyPasskey(auth, otherAuth);
        await confirmDeviceApproval(newPage, confirmation);
        await waitForEditor(newPage);

        await copyPasskey(otherAuth, auth);
        const devicesDialog = await openSettings(page);
        await devicesDialog.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
        const otherDeviceRow = devicesDialog
          .getByTestId("device-row")
          .filter({ hasNotText: "この端末" })
          .filter({ hasText: "承認済み" });
        await expect(otherDeviceRow).toBeVisible();
        await otherDeviceRow.getByRole("button", { name: "失効", exact: true }).click();

        const reviewRotation = devicesDialog.getByRole("button", {
          name: "鍵の更新を確認",
          exact: true,
        });
        await expect(reviewRotation).toBeVisible();
        await checkAccessibility(page, info, "device-revocation-notice", colorScheme);

        await reviewRotation.click();
        const rotationDialog = page.getByRole("dialog", {
          name: "端末失効後の鍵更新",
          exact: true,
        });
        await expect(rotationDialog).toBeVisible();
        await rotationDialog.getByRole("button", { name: "配布先を確認", exact: true }).click();
        await expect(
          rotationDialog.getByText("次の端末に新しい保管庫の鍵を配布します。", { exact: true }),
        ).toBeVisible();
        await openRecoveryReissueIfAvailable(rotationDialog);
        await checkAccessibility(page, info, "device-revocation-rotation", colorScheme);
        await page.keyboard.press("Escape");
        await expect(rotationDialog).toBeHidden();
      } finally {
        await second.close();
      }
    });

    test("ワークスペース共有・招待・メンバーロール変更を検査する", async ({
      page,
      browser,
    }, info) => {
      test.setTimeout(120000);
      await registerCloudAccount(page);
      const memberContext = await newClientContext(browser, {
        colorScheme,
        reducedMotion: "reduce",
      });
      try {
        const member = await memberContext.newPage();
        await member.addInitScript(
          (theme) => localStorage.setItem("veylo-theme", theme),
          colorScheme,
        );
        await registerCloudAccount(member);

        const ownerSettings = await openWorkspaceSettingsTab(page);
        await ownerSettings.getByLabel("新しいワークスペース名").fill("共有検証チーム");
        await ownerSettings
          .getByRole("button", { name: "ワークスペースを作成", exact: true })
          .click();
        await expect(page.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
          "共有検証チーム",
        );
        await ownerSettings.getByRole("button", { name: "招待リンクを発行", exact: true }).click();
        const inviteInput = ownerSettings.getByRole("textbox", {
          name: "招待リンク",
          exact: true,
        });
        await expect(inviteInput).toBeVisible();
        const inviteLink = await inviteInput.inputValue();
        expect(inviteLink).toContain("#invite=");
        await waitForWorkspaceMembersSettled(ownerSettings);
        await checkAccessibility(page, info, "workspace-invite-issue", colorScheme);
        await ownerSettings.getByRole("button", { name: "閉じる", exact: true }).click();

        await member.goto(inviteLink);
        await member.getByRole("button", { name: "パスキーで開く", exact: true }).click();
        const inviteDialog = member.getByRole("dialog", {
          name: "ワークスペースへの招待",
          exact: true,
        });
        await expect(inviteDialog).toBeVisible();
        await checkAccessibility(member, info, "workspace-invite-accept", colorScheme);
        await inviteDialog
          .getByRole("button", { name: "ワークスペースに参加", exact: true })
          .click();
        await expect(inviteDialog).toBeHidden();
        await expect(member.locator('button[aria-label^="ワークスペースを切り替え"]')).toHaveText(
          "共有検証チーム",
        );

        const manageDialog = await openWorkspaceSettingsTab(page);
        const roleSelect = manageDialog.getByRole("combobox", { name: / の権限$/ });
        await expect(roleSelect).toBeVisible();
        await expect(manageDialog.getByLabel("メンバーを検索", { exact: true })).toBeVisible();
        await waitForWorkspaceMembersSettled(manageDialog);
        await checkAccessibility(page, info, "workspace-member-roles", colorScheme);

        await roleSelect.selectOption("editor");
        await expect(
          manageDialog.getByText("メンバーの権限を変更しました", { exact: true }),
        ).toBeVisible();
        await waitForWorkspaceMembersSettled(manageDialog);
        await checkAccessibility(page, info, "workspace-member-role-updated", colorScheme);
        await manageDialog.getByRole("button", { name: "閉じる", exact: true }).click();
      } finally {
        await memberContext.close();
      }
    });

    test("アカウント切替・ログアウト・Passkeyロック解除を検査する", async ({ page }, info) => {
      await page.goto("/");
      await passkey(page, true);
      await page.getByRole("button", { name: "新しく始める", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "どこで使いますか？", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "gate-choice", colorScheme);

      await page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
      const setupDialog = page.getByRole("dialog", {
        name: "復旧キーを保管してください",
        exact: true,
      });
      await expect(setupDialog).toBeVisible();
      await checkAccessibility(page, info, "gate-setup-dialog", colorScheme);
      const recovery = await setupDialog.getByTestId("recovery-key").innerText();
      await setupDialog
        .getByRole("button", { name: "保管したのでパスキーを設定", exact: true })
        .click();
      await waitForEditor(page);

      await page.getByRole("button", { name: "ロック", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
      ).toBeVisible();
      await page.getByText("別の方法を使用", { exact: true }).click();
      await expect(
        page.getByRole("button", { name: "別のアカウントでログイン", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "passkey-unlock-local", colorScheme);

      await unlockPasskey(page);
      await waitForEditor(page);
      await human(page);
      await register(page, recovery);

      await page.getByRole("button", { name: "ロック", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "ログアウトして別のアカウントへ", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "passkey-unlock-cloud", colorScheme);

      await unlockPasskey(page);
      await waitForEditor(page);
      const settings = await openSettings(page);
      await settings.getByRole("tab", { name: "アカウントと端末", exact: true }).click();
      await settings
        .getByRole("button", { name: "ログアウト（別アカウントへ切り替え）", exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: "Veylo を使い始める", exact: true }),
      ).toBeVisible();
      await checkAccessibility(page, info, "gate-after-logout", colorScheme);
    });

    test("モーダル表示中に重畳されたエラー通知のコントラストとフォーカス管理を検査する", async ({
      page,
    }, info) => {
      await page.goto("/");
      await chooseLocalVault(page);
      await page.getByRole("button", { name: "閉じる", exact: true }).click();
      await page.getByRole("button", { name: "戻る", exact: true }).click();
      await page.getByText("別の方法を使用", { exact: true }).click();
      const restoreTrigger = page.getByRole("button", {
        name: "暗号化バックアップから復元",
        exact: true,
      });
      await restoreTrigger.click();
      const restoreModal = page.getByRole("dialog", { name: "暗号化バックアップから復元" });
      await expect(restoreModal).toBeVisible();
      await restoreModal.getByLabel("バックアップファイル").setInputFiles({
        name: "invalid.veylo",
        mimeType: "application/json",
        buffer: Buffer.from("{invalid json"),
      });
      await restoreModal.getByLabel("復旧キー", { exact: true }).fill("A".repeat(43));
      await restoreModal.getByRole("button", { name: "検証して復元", exact: true }).click();
      const restoreToast = page.getByRole("alert");
      await expectToastInFront(restoreToast);
      await expect(restoreModal).toBeVisible();
      await checkAccessibility(page, info, "modal-restore-error-toast", colorScheme);
      const dismissRestoreError = page.getByRole("button", { name: "エラーを閉じる", exact: true });
      await dismissRestoreError.focus();
      await expect(dismissRestoreError).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(restoreToast).toHaveCount(0);
      await expect(restoreModal).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(restoreModal).toBeHidden();

      await createVault(page);
      const settingsTrigger = page.getByRole("button", { name: "設定とセキュリティ", exact: true });
      await settingsTrigger.click();
      const settingsModal = page.getByRole("dialog", { name: "設定とセキュリティ", exact: true });
      await expect(settingsModal).toBeVisible();
      await settingsModal
        .getByLabel("復旧キーで確認", { exact: true })
        .fill("invalid-recovery-key");
      await settingsModal
        .getByRole("button", { name: "バックアップを書き出す", exact: true })
        .click();
      const settingsToast = page.getByRole("alert");
      await expectToastInFront(settingsToast);
      await expect(settingsModal).toBeVisible();
      await checkAccessibility(page, info, "modal-settings-error-toast", colorScheme);
      const dismissSettingsError = page.getByRole("button", {
        name: "エラーを閉じる",
        exact: true,
      });
      await dismissSettingsError.focus();
      await expect(dismissSettingsError).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(settingsToast).toHaveCount(0);
      await expect(settingsModal).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(settingsModal).toBeHidden();
      await expect(settingsTrigger).toBeFocused();
    });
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
