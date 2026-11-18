import { registerFixtureHooks, master, createVault } from "./veylo.fixture";
import { test, expect } from "@playwright/test";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { notionZip } from "../fixtures/notion-export";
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
  const row = (title: string) => page.locator(".page-tree .page-link").filter({ hasText: title });
  const titles = page.locator(".page-tree .page-link > span:nth-child(2)");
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
  await page.getByLabel("ページを検索").fill("子ページA");
  await expect(row("子ページA")).toBeVisible();
  await page.getByLabel("ページを検索").fill("");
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
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(titles).toHaveText(expected);
  await page.reload();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(titles).toHaveText(expected);
});
test("Notion ZIPをオフラインで取り込み、階層・内部リンク・表・添付を編集して再解除できる", async ({
  page,
  context,
}) => {
  await createVault(page);
  await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
  const input = page.getByLabel("Notionエクスポートファイル");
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
  await expect(page.locator(".page-tree")).toContainText("使い方");
  await expect(page.locator(".page-tree .page-link")).toHaveCount(5);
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
  await page.locator(".page-tree .page-link").filter({ hasText: "タスク" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await expect(page.locator(".bn-editor table")).toContainText("一行目");
  await page.getByLabel("ページタイトル").fill("取り込み後の編集");
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page.getByLabel("マスターパスワード", { exact: true }).fill(master);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await page.locator(".page-tree .page-link").filter({ hasText: "取り込み後の編集" }).click();
  await expect(page.locator(".bn-editor table")).toContainText("タスク, 1");
  await context.setOffline(false);
});
