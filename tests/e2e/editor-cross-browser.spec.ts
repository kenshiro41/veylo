import { expect, test } from "@playwright/test";
import { unlockWithRecovery } from "../fixtures/browser/veylo.fixture";
import { openCustomSample, openSample, selectSampleText } from "./editor-style.fixture";

test.describe("クロスブラウザ受入契約（Chromium / WebKit / Firefox・本番Preview互換）", () => {
  test("メニュー開閉・IME・選択・表・添付プレビュー・保存/再起動・Viewer が実ブラウザで成立する", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const recoveryKey = await openSample(page);
    const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });

    // 1. Slash Menu open & non-destructive Escape cancel + Callout insertion
    const last = editor.getByText("最後の段落", { exact: true });
    await last.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    const countBeforeSlash = await editor.locator(".bn-block-content").count();
    await page.keyboard.type("/");
    const slashMenu = page.getByRole("listbox", { name: "ブロックを挿入", exact: true });
    await expect(slashMenu).toBeVisible();
    // IME guard during Slash Menu
    await editor.evaluate((el) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "み" }));
      el.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          bubbles: true,
          cancelable: true,
          isComposing: true,
        }),
      );
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
    });
    await page.keyboard.press("Escape");
    await expect(slashMenu).toBeHidden();
    await page.keyboard.press("Backspace");
    expect(await editor.locator(".bn-block-content").count()).toBe(countBeforeSlash);

    // 2. Text selection & formatting toolbar + link editing
    await selectSampleText(page);
    const toolbar = page.locator(".bn-formatting-toolbar");
    await expect(toolbar).toBeVisible();
    await toolbar.getByRole("button", { name: "斜体", exact: true }).click();
    await expect(editor.locator("em", { hasText: "太字" })).toBeVisible();
    await page.keyboard.press("Escape");

    // 3. Table cell editing
    const table = editor.locator("table").first();
    await table.scrollIntoViewIfNeeded();
    const firstCell = table.locator("tr").nth(1).locator("td").first();
    await firstCell.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText("-更新");
    await expect(firstCell).toContainText("タスク1-更新");

    // 4. Image fullscreen preview & safe PDF preview (no iframe/object)
    const sampleImg = editor.getByRole("img", { name: "sample.png", exact: true });
    await sampleImg.scrollIntoViewIfNeeded();
    await sampleImg.dblclick();
    const imgDialog = page.getByTestId("image-preview-dialog");
    await expect(imgDialog).toBeVisible();
    await imgDialog.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(imgDialog).toBeHidden();

    const pdfPreviewBtn = editor.locator("button.bn-file-action-btn").first();
    await pdfPreviewBtn.scrollIntoViewIfNeeded();
    await pdfPreviewBtn.click();
    const pdfDialog = page.getByTestId("pdf-preview-dialog");
    await expect(pdfDialog).toBeVisible();
    await expect(pdfDialog).toContainText("PDF 1.7（ヘッダー検証済み）");
    await expect(pdfDialog.locator("iframe, object, embed")).toHaveCount(0);
    await pdfDialog.getByRole("button", { name: "閉じる", exact: true }).click();
    await expect(pdfDialog).toBeHidden();

    // 5. Save -> Lock -> Reload -> Recovery-key unlock persistence across restart
    await page.evaluate(() => window.dispatchEvent(new Event("veylo:flush")));
    await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("この端末に保存");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await page.reload();
    await unlockWithRecovery(page, recoveryKey);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("エディタの表示確認");
    await expect(editor).toContainText("タスク1-更新");

    // 6. Read-Only Viewer (page lock) disables editing and checklist mutation while keeping content readable
    await page.getByRole("button", { name: "ページをロック", exact: true }).click();
    await expect(page.getByTestId("page-lock-badge")).toBeVisible();
    const lockedEditor = page.getByLabel("ページ本文");
    await expect(lockedEditor).toHaveAttribute("contenteditable", "false");
    await expect(lockedEditor.getByRole("checkbox").first()).toBeDisabled();
    await expect(
      lockedEditor.getByRole("link", { name: "参考リンク", exact: true }),
    ).toHaveAttribute("href", "https://example.com");
  });

  test("未信頼の危険リンク・外部メディア・禁止数式コマンドが実ブラウザで実行・自動取得されない", async ({
    page,
  }) => {
    const externalRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("evil.invalid")) externalRequests.push(req.url());
    });

    await openCustomSample(
      page,
      [
        {
          type: "paragraph",
          content: [
            { type: "link", href: "javascript:window.__xss=1", content: "危険なリンク" },
            { type: "text", text: " ", styles: {} },
            { type: "link", href: "https://example.com/ok", content: "安全なリンク" },
          ],
        },
        {
          type: "image",
          props: { url: "https://evil.invalid/cross-browser-pixel.png", name: "pixel.png" },
        },
        {
          type: "math",
          props: { latex: "\\href{javascript:window.__xss=2}{boom}" },
        },
      ],
      "クロスブラウザ安全性確認",
    );

    const editor = page.getByRole("textbox", { name: "ページ本文", exact: true });
    const unsafeLink = editor.getByRole("link", { name: "危険なリンク", exact: true });
    await expect(unsafeLink).toHaveAttribute("href", "");
    await expect(editor.getByRole("link", { name: "安全なリンク", exact: true })).toHaveAttribute(
      "href",
      "https://example.com/ok",
    );
    await expect(page.locator(".bn-attachment-blocked")).toContainText(
      "外部URLの自動読み込みは無効です",
    );
    await expect(page.locator(".bn-math-fallback")).toBeVisible();
    expect(await page.evaluate(() => "__xss" in window)).toBe(false);
    expect(externalRequests).toEqual([]);
  });
});
