import { test, expect } from "@playwright/test";
import { registerFixtureHooks, createVault } from "../fixtures/browser/veylo.fixture";

registerFixtureHooks();

test("ページを複製すると本文・タグを引き継ぎ、複製先だけ編集できる", async ({ page }) => {
  await createVault(page);

  const title = page.getByLabel("ページタイトル");
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await title.fill("複製元");
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("仕事");
  await page.getByRole("option", { name: "「仕事」を追加", exact: true }).click();
  await title.click();
  await editor.click();
  await page.keyboard.type("複製される本文");
  await expect(editor).toContainText("複製される本文");

  await page.getByRole("button", { name: "ページをロック", exact: true }).click();
  const locked = page.getByTestId("page-lock-badge");
  await expect(locked).toBeVisible();
  await page.getByRole("button", { name: "ページを複製", exact: true }).click();

  const dialog = page.getByRole("dialog", { name: "このページを複製しますか？" });
  await dialog.getByRole("checkbox", { name: "このページの子ページにする" }).check();
  await dialog.getByRole("button", { name: "複製する" }).click();
  await expect(title).toHaveValue("複製元のコピー");
  await expect(page.getByRole("button", { name: /^親ページ / })).toContainText("複製元");
  await expect(editor).toContainText("複製される本文");
  await expect(page.getByRole("button", { name: /^タグ / })).toContainText("仕事");
  await expect(page.getByRole("button", { name: "ページをロック", exact: true })).toBeVisible();

  await title.fill("複製先だけ変更");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.type(" 複製先の追記");
  await expect(editor).toContainText("複製先の追記");

  await page
    .getByRole("navigation", { name: "ページ一覧" })
    .getByRole("button", { name: /複製元$/ })
    .click();
  await expect(title).toHaveValue("複製元");
  await expect(locked).toBeVisible();
  await expect(page.getByTestId("document")).toContainText("複製される本文");
  await expect(page.getByTestId("document")).not.toContainText("複製先の追記");
});

test("テンプレートを保存し、一覧から編集・新規作成・削除できる", async ({ page }) => {
  await createVault(page);
  const title = page.getByLabel("ページタイトル");
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await title.fill("原本");
  await editor.click();
  await page.keyboard.type("定型文");
  await button("テンプレートとして保存").click();
  await button("テンプレート").click();
  await button("原本を編集").click();
  await title.fill("週報");
  await button("週報からページを作成").click();
  await expect(button("テンプレートとして保存")).toBeVisible();
  await expect(editor).toContainText("定型文");
  await title.fill("今週");
  await button("週報を削除").click();
  await page
    .getByRole("dialog", { name: "このページをゴミ箱へ移動しますか？" })
    .getByRole("button", { name: "ゴミ箱へ移動", exact: true })
    .click();
  await expect(button("テンプレート")).toHaveCount(0);
  const pages = page.getByRole("navigation", { name: "ページ一覧" });
  await expect(pages.getByRole("button", { name: /今週$/ })).toBeVisible();
  await expect(pages.getByRole("button", { name: /原本$/ })).toBeVisible();
});

test("新規ページ作成後に標準テンプレートを選択すると見出しとチェックリストが挿入される", async ({
  page,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "ページを追加", exact: true }).click();

  const title = page.getByLabel("ページタイトル");
  await expect(title).toHaveValue("無題のページ");
  const starter = page.getByRole("region", { name: "標準テンプレート", exact: true });
  await expect(starter).toBeVisible();

  await starter.getByRole("button", { name: "日報テンプレート", exact: true }).click();
  await expect(starter).toHaveCount(0);
  await expect(title).toHaveValue("日報");

  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect(editor.getByRole("heading", { name: "今日やったこと", exact: true })).toBeVisible();
  await expect(editor.getByRole("heading", { name: "気づき・課題", exact: true })).toBeVisible();
  await expect(editor.getByRole("heading", { name: "明日の予定", exact: true })).toBeVisible();
  await expect(editor.getByRole("checkbox")).toHaveCount(2);

  await page.keyboard.type("テンプレート選択UIの実装");
  await expect(editor).toContainText("テンプレート選択UIの実装");
});

test("タグの使用件数を確認し、ロック中のページを除いて変更・統合・削除する", async ({ page }) => {
  await createVault(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByRole("button", { name: /^タグ / }).click();
  await page.getByRole("combobox", { name: "タグを検索", exact: true }).fill("仕事, 個人");
  await page.getByRole("option", { name: /を追加/ }).click();
  await page.getByLabel("ページタイトル").click();
  await button("ページをロック").click();
  await button("ページを複製").click();
  await button("複製する").click();
  await expect(button("ページをロック")).toBeVisible();
  await button("タグ").click();
  await button("タグを管理").click();
  const dialog = page.getByRole("dialog", { name: "タグを管理" });
  await dialog.getByRole("button", { name: /仕事.*2ページ/ }).click();
  const input = dialog.getByLabel("新しいタグ名");
  await input.fill("業務");
  await button("名前を変更").click();
  await expect(dialog).toContainText("1ページをスキップしました");
  await dialog.getByRole("button", { name: /業務.*1ページ/ }).click();
  await input.fill("個人");
  await button("統合").click();
  await dialog.getByRole("button", { name: /個人.*2ページ/ }).click();
  await dialog.getByRole("button", { name: "削除", exact: true }).click();
  await button("削除を確定").click();
  await expect(dialog.getByRole("button", { name: /個人.*1ページ/ })).toBeVisible();
  await dialog.getByRole("button", { name: "閉じる" }).click();
  await expect(button("タグ")).toBeFocused();
});

test("オフラインでも今日のノートに日報を一度だけ適用し再度開ける", async ({ page, context }) => {
  await createVault(page);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("設定とセキュリティ").click();
  await page.getByRole("tab", { name: "ワークスペース", exact: true }).click();
  await page.getByLabel("保存先の親ページ").selectOption({ label: "使い方" });
  await page.getByLabel("既定のテンプレート").selectOption({ label: "日報" });
  await page.getByLabel("日付の形式").selectOption("YYYY/MM/DD");
  await button("デイリーノートの設定を保存").click();
  await expect(page.getByText("デイリーノートの設定を保存しました")).toBeVisible();
  await button("閉じる").click();
  await context.setOffline(true);
  await button("今日のノート").click();
  const title = page.getByLabel("ページタイトル");
  const today = await page.evaluate(() =>
    new Date().toLocaleDateString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit" }),
  );
  await expect(title).toHaveValue(today);
  const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
  await expect(editor.getByRole("heading", { name: "今日やったこと" })).toBeVisible();
  await editor.click();
  await page.keyboard.type("offline");
  await button("ページを追加").click();
  await expect(title).toHaveValue("無題のページ");
  await page.keyboard.press("Control+Shift+y");
  await expect(title).toHaveValue(today);
  await expect(editor).toContainText("offline");
});
