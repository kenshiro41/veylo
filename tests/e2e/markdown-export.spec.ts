import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { unzipSync } from "fflate";
import { createVault, waitForEditor } from "../fixtures/browser/veylo.fixture";

for (const layout of [
  { name: "PC", viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false },
  { name: "モバイル", viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
] as const) {
  test.describe(`Markdown書き出し (${layout.name})`, () => {
    test.use({ viewport: layout.viewport, isMobile: layout.isMobile, hasTouch: layout.hasTouch });

    test("選択中のページを日本語のファイル名でダウンロードできる", async ({ page }) => {
      await createVault(page);
      await page.getByLabel("ページタイトル").fill("日本語の長いメモ");
      const editor = await waitForEditor(page);
      await editor.click();
      await page.keyboard.type("本文のエクスポート確認");
      const pageId = new URL(page.url()).pathname.split("/").at(-1);
      expect(pageId).toMatch(/^[0-9a-f-]{36}$/u);

      const dialog = page.getByRole("dialog", { name: /Markdown/ });
      const open = page.getByRole("button", { name: "Markdownを書き出す", exact: true });
      const downloads: string[] = [];
      page.on("download", (file) => downloads.push(file.suggestedFilename()));
      await open.click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText("平文");

      await dialog.getByRole("button", { name: "キャンセル" }).click();
      await expect(dialog).toHaveCount(0);
      await open.click();
      const downloading = page.waitForEvent("download");
      await dialog.getByRole("button", { name: "書き出す", exact: true }).click();
      const download = await downloading;
      expect(download.suggestedFilename()).toBe(`日本語の長いメモ-${pageId}.md`);
      const path = await download.path();
      expect(path).toBeTruthy();
      if (!path) throw new Error("ダウンロードファイルのパスを取得できません");
      const markdown = await readFile(path, "utf8");
      expect(markdown).toContain("# 日本語の長いメモ");
      expect(markdown).toContain("本文のエクスポート確認");
      expect(downloads).toEqual([download.suggestedFilename()]);
      await expect(dialog).toHaveCount(0);

      for (const range of ["subtree", "workspace"]) {
        await open.click();
        const select = dialog.getByRole("combobox", { name: "書き出す範囲" });
        await expect(select).toHaveValue("page");
        await select.selectOption(range);
        const saving = page.waitForEvent("download");
        await dialog.getByRole("button", { name: "書き出す", exact: true }).click();
        const archive = await saving;
        expect(archive.suggestedFilename()).toMatch(/\.zip$/u);
        const entries = unzipSync(await readFile(await archive.path()));
        expect(new TextDecoder().decode(entries[download.suggestedFilename()])).toBe(markdown);
      }
      await expect(dialog).toHaveCount(0);
    });
  });
}
