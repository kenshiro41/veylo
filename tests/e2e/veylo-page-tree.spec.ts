import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import {
  registerFixtureHooks,
  createVault,
  unlockPasskey,
} from "../fixtures/browser/veylo.fixture";
import { notionZip } from "../fixtures/notion-export";
import { requireValue } from "../fixtures/required";
registerFixtureHooks();
test("階層を開閉し、親子関係を保ってページ順を変更・保存する", async ({ page }) => {
  await createVault(page);
  await page.getByLabel("ページタイトル").fill("親ページA");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("親ページB");
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("子ページA");
  await page.getByRole("button", { name: /^親ページ / }).click();
  await page.getByPlaceholder("親ページを検索", { exact: true }).fill("親ページA");
  await page.getByRole("option", { name: "親ページA", exact: true }).click();
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await page.getByLabel("ページタイトル").fill("親ページC");
  const row = (title: string) =>
    page.locator('[data-testid="page-link"]').filter({ hasText: title });
  const titles = page.locator('[data-testid="page-link-title"]');
  await expect(titles).toHaveText(["親ページA", "子ページA", "親ページB", "親ページC"]);
  await row("親ページC").dragTo(row("親ページA"), { targetPosition: { x: 60, y: 4 } });
  await expect(titles).toHaveText(["親ページC", "親ページA", "子ページA", "親ページB"]);
  const parentPadding = await row("親ページA").evaluate((element) =>
    parseFloat(getComputedStyle(element).paddingLeft),
  );
  const childPadding = await row("子ページA").evaluate((element) =>
    parseFloat(getComputedStyle(element).paddingLeft),
  );
  expect(childPadding).toBeGreaterThan(parentPadding);
  await page.getByRole("button", { name: "親ページAの子ページを折りたたむ", exact: true }).click();
  await expect(row("子ページA")).toHaveCount(0);
  await page.getByRole("button", { name: "検索", exact: true }).click();
  await page.getByLabel("ページを検索", { exact: true }).fill("子ページA");
  await expect(row("子ページA")).toBeVisible();
  await page.getByLabel("ページを検索", { exact: true }).fill("");
  await expect(row("子ページA")).toHaveCount(0);
  await page.getByRole("button", { name: "親ページAの子ページを展開", exact: true }).click();
  await row("親ページB").focus();
  await row("親ページB").press("Alt+ArrowUp");
  await expect(titles).toHaveText(["親ページC", "親ページB", "親ページA", "子ページA"]);
  await row("親ページA").click();
  await page.getByLabel("ページタイトル").fill("親ページA更新");
  const expected = ["親ページC", "親ページB", "親ページA更新", "子ページA"];
  await expect(titles).toHaveText(expected);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(titles).toHaveText(expected);
  await page.reload();
  await unlockPasskey(page);
  await expect(titles).toHaveText(expected);
});
test("Notion ZIPをオフラインで取り込み、階層・内部リンク・表・添付を編集して再解除できる", async ({
  page,
  context,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page
    .getByRole("button", { name: "Markdown・Obsidian・Notionからインポート", exact: true })
    .click();
  const input = page.getByLabel("Markdown・Obsidian・Notionファイル");
  await expect(input).toBeVisible();
  await context.setOffline(true);
  await input.setInputFiles({
    name: "notion.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(notionZip()),
  });
  await expect(
    page.getByText("4ページ・2件の添付を追加します。既存のページは変更しません。", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "インポート", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("仕事");
  await expect(page.locator('nav[aria-label="ページ一覧"]')).toContainText("使い方");
  await expect(page.locator('[data-testid="page-link"]')).toHaveCount(5);
  await page.getByRole("link", { name: "子ページ", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("子ページ");
  await expect(page.getByRole("button", { name: /^親ページ / })).toHaveText("仕事");
  await expect(page.locator(".bn-editor")).toContainText("const answer = 42;");
  await expect
    .poll(() =>
      page
        .locator(".bn-editor img")
        .first()
        .evaluate((img) => {
          if (!(img instanceof HTMLImageElement)) throw new Error("Expected image");
          return img.naturalWidth;
        }),
    )
    .toBe(1);
  await page.getByRole("link", { name: "親ページ", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("仕事");
  const download = page.waitForEvent("download");
  await page.getByRole("link", { name: "資料", exact: true }).click();
  const downloaded = await download;
  expect(await readFile(await downloaded.path(), "utf8")).toContain("Notion attachment test");
  await page.locator('[data-testid="page-link"]').filter({ hasText: "タスク" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await expect(page.locator(".bn-editor table")).toContainText("一行目");
  await page.getByLabel("ページタイトル").fill("取り込み後の編集");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await page.locator('[data-testid="page-link"]').filter({ hasText: "取り込み後の編集" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await context.setOffline(false);
});

test("ページツリー行の操作メニューから子ページ作成・お気に入り・複製・ゴミ箱へ移動を実行できる", async ({
  page,
}) => {
  await createVault(page);
  const title = page.getByLabel("ページタイトル");
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await title.fill("対象ページ");
  await editor.click();
  await page.keyboard.type("複製対象の本文");
  await expect(editor).toContainText("複製対象の本文");

  await page.getByRole("button", { name: "ページを追加", exact: true }).click();
  await title.fill("閲覧中ページ");
  await expect(title).toHaveValue("閲覧中ページ");

  const pageRow = (name: string) =>
    page
      .locator('[data-testid="page-row"]')
      .filter({ has: page.getByTestId("page-link-title").getByText(name, { exact: true }) });
  const targetRow = pageRow("対象ページ");
  const targetMenuTrigger = targetRow.getByRole("button", {
    name: "ページ操作メニュー",
    exact: true,
  });

  // Hover reveals row menu and toggles favorite without switching away from 閲覧中ページ.
  await targetRow.hover();
  await expect(targetMenuTrigger).toHaveCSS("opacity", "1");
  await targetMenuTrigger.click();
  await page.getByRole("menuitem", { name: "お気に入りに追加", exact: true }).click();
  await expect(title).toHaveValue("閲覧中ページ");
  await page.getByRole("button", { name: "お気に入り", exact: true }).click();
  await expect(page.locator('[data-testid="page-link-title"]')).toHaveText([
    "使い方",
    "対象ページ",
  ]);
  await page.getByRole("button", { name: /すべてのページ/ }).click();

  // Keyboard open duplicates non-selected page with its body.
  await targetMenuTrigger.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("menu", { name: "対象ページの操作メニュー", exact: true }),
  ).toBeVisible();
  await page.getByRole("menuitem", { name: "複製", exact: true }).click();
  await expect(title).toHaveValue("対象ページのコピー");
  await expect(editor).toContainText("複製対象の本文");

  // Create child page directly from 対象ページ's row menu.
  await targetRow.hover();
  await targetMenuTrigger.click();
  await page.getByRole("menuitem", { name: "子ページを作成", exact: true }).click();
  await expect(title).toHaveValue("無題のページ");
  await title.fill("メニュー作成の子");
  await expect(page.getByRole("button", { name: /^親ページ / })).toHaveText("対象ページ");

  // Move non-selected 対象ページのコピー to trash via row menu; cancel preserves row, confirm deletes without changing active page.
  const copyRow = pageRow("対象ページのコピー");
  const copyMenuTrigger = copyRow.getByRole("button", {
    name: "ページ操作メニュー",
    exact: true,
  });
  await copyRow.hover();
  await copyMenuTrigger.click();
  await page.getByRole("menuitem", { name: "ゴミ箱へ移動", exact: true }).click();
  const deleteDialog = page.getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" });
  await expect(deleteDialog).toContainText("「対象ページのコピー」をゴミ箱へ移動し");
  await deleteDialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(copyMenuTrigger).toBeFocused();
  await expect(copyRow).toBeVisible();

  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "ゴミ箱へ移動", exact: true }).click();
  await deleteDialog.getByRole("button", { name: "ゴミ箱へ移動", exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  await expect(copyRow).toHaveCount(0);
  await expect(title).toHaveValue("メニュー作成の子");

  // Persist across lock/unlock.
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await unlockPasskey(page);
  await expect(page.locator('[data-testid="page-link-title"]')).toHaveText([
    "使い方",
    "対象ページ",
    "メニュー作成の子",
    "閲覧中ページ",
  ]);
});

test.describe("モバイル幅でのページツリー行メニュー", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("ホバーなしで44px操作ボタンからページ操作を実行できる", async ({ page }) => {
    await createVault(page);
    await page.getByRole("button", { name: "メニュー", exact: true }).click();
    const sidebar = page.getByRole("dialog", { name: "サイドバー" });
    const link = sidebar.locator('[data-testid="page-link"]').first();
    const trigger = sidebar
      .getByRole("button", { name: "ページ操作メニュー", exact: true })
      .first();
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveCSS("opacity", "1");

    const linkBox = requireValue(await link.boundingBox());
    const triggerBox = requireValue(await trigger.boundingBox());
    expect(triggerBox.width).toBeGreaterThanOrEqual(44);
    expect(triggerBox.height).toBeGreaterThanOrEqual(44);
    expect(triggerBox.x).toBeGreaterThanOrEqual(linkBox.x + linkBox.width - 1);

    await trigger.tap();
    const menu = page.getByRole("menu", { name: "使い方の操作メニュー", exact: true });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: "子ページを作成", exact: true }).tap();
    await expect(sidebar.locator('[data-testid="page-link"]')).toHaveCount(2);
  });
});
