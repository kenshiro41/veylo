import { expect, test } from "@playwright/test";
import type * as VaultClient from "@/application/vault.client";
import { createVault, unlockPasskey } from "../fixtures/browser/veylo.fixture";
import { openSample } from "./editor-style.fixture";

const TINY_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNQTX4NAAIkAXSaGkHUAAAAAElFTkSuQmCC",
  "base64",
);
const SAMPLE_PDF_BUFFER = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF", "utf8");
const UNSUPPORTED_HEIC_BUFFER = Buffer.from(
  "\x00\x00\x00\x18ftypheic\x00\x00\x00\x00invalid",
  "latin1",
);

test.describe("モバイルの添付・複数選択・カメラ・プレビュー・サイズ変更", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  for (const theme of ["light", "dark"] as const) {
    test(`複数選択の途中失敗・カメラ導線・全画面拡大・タップ幅変更・PDF安全プレビュー (${theme})`, async ({
      page,
    }) => {
      await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
      await createVault(page);
      const editor = page.getByLabel("ページ本文");
      await expect(editor).toBeVisible();

      // Open file panel from compact dock "+"
      await editor.tap();
      const dock = page.getByRole("region", { name: "モバイル編集ツールバー", exact: true });
      await expect(dock).toBeVisible();
      await dock.getByRole("button", { name: "ブロックを追加", exact: true }).tap();
      await page
        .getByRole("listbox")
        .getByRole("option", { name: /^ファイル/ })
        .tap();

      const panel = page.locator(".bn-panel");
      await expect(panel).toBeVisible();
      // External URL embed tab must not exist.
      await expect(panel.getByRole("tab", { name: "埋め込み" })).toHaveCount(0);
      await expect(panel.locator('[data-test="embed-input"]')).toHaveCount(0);

      // Verify Photo + Camera inputs are present and meet 44px touch target height.
      const cameraLabel = panel.getByText("カメラで撮影", { exact: true });
      await expect(cameraLabel).toBeVisible();
      const cameraBox = await cameraLabel.boundingBox();
      expect(cameraBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      await expect(panel.locator('input[capture="environment"]')).toHaveAttribute(
        "accept",
        "image/*",
      );
      await expect(panel.getByText("写真を選択", { exact: true })).toBeVisible();

      // Multi-file upload with partial failure (valid PNG + unsupported HEIC + valid PDF)
      const uploadLabel = panel.getByText("ファイルをアップロード", { exact: true });
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), uploadLabel.tap()]);
      expect(chooser.isMultiple()).toBe(true);
      await chooser.setFiles([
        { name: "photo-1.png", mimeType: "image/png", buffer: TINY_PNG_BUFFER },
        { name: "broken.heic", mimeType: "image/heic", buffer: UNSUPPORTED_HEIC_BUFFER },
        { name: "manual.pdf", mimeType: "application/pdf", buffer: SAMPLE_PDF_BUFFER },
      ]);

      const statusBar = page.getByTestId("attachment-status-bar");
      await expect(statusBar).toBeVisible();
      await expect(statusBar).toContainText("2件を添付、1件が失敗しました");
      await expect(statusBar).toContainText("HEIC/HEIF");

      const uploadedImage = editor.getByRole("img", { name: "photo-1.png", exact: true });
      await expect(uploadedImage).toBeVisible();
      await expect(uploadedImage).toHaveAttribute("src", /^blob:/u);
      await expect(uploadedImage).toHaveJSProperty("naturalWidth", 1);

      // Tap image -> direct toolbar width preset & fullscreen zoom preview
      await uploadedImage.tap();
      const widthBtn = page.getByRole("button", { name: "表示幅を変更", exact: true });
      await expect(widthBtn).toBeVisible();
      const widthBtnBox = await widthBtn.boundingBox();
      expect(widthBtnBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);
      expect(widthBtnBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      await widthBtn.tap();
      await page.getByRole("menuitem", { name: "小 (50%)", exact: true }).tap();

      const previewBtn = page.getByRole("button", { name: "拡大表示", exact: true });
      await expect(previewBtn).toBeVisible();
      await previewBtn.tap();
      const imageDialog = page.getByTestId("image-preview-dialog");
      await expect(imageDialog).toBeVisible();
      await expect(
        imageDialog.getByRole("img", { name: "photo-1.png", exact: true }),
      ).toHaveAttribute("src", /^blob:/u);
      await imageDialog.getByRole("button", { name: "拡大", exact: true }).tap();
      await expect(imageDialog).toContainText("150%");
      await imageDialog.getByRole("button", { name: "倍率 150%（リセット）" }).tap();
      await expect(imageDialog).toContainText("100%");
      await imageDialog.getByRole("button", { name: "閉じる", exact: true }).tap();
      await expect(imageDialog).toBeHidden();

      // Safe PDF preview dialog (magic byte verified, no iframe/object, 44px controls)
      const pdfBtn = editor.getByRole("button", { name: "manual.pdfをプレビュー", exact: true });
      await expect(pdfBtn).toBeVisible();
      const pdfBtnBox = await pdfBtn.boundingBox();
      expect(pdfBtnBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);
      await pdfBtn.tap();

      const pdfDialog = page.getByTestId("pdf-preview-dialog");
      await expect(pdfDialog).toBeVisible();
      await expect(pdfDialog).toContainText("PDF 1.7（ヘッダー検証済み）");
      await expect(pdfDialog.locator("iframe, object, embed")).toHaveCount(0);
      const downloadLink = pdfDialog.getByRole("link", { name: "ダウンロード", exact: true });
      await expect(downloadLink).toHaveAttribute("download", "manual.pdf");
      await expect(downloadLink).toHaveAttribute("href", /^blob:/u);
      await pdfDialog.getByRole("button", { name: "閉じる", exact: true }).tap();
      await expect(pdfDialog).toBeHidden();
    });
  }
});

test.describe("オフライン添付保全・ロック解除・外部URL無断通信なし", () => {
  test.use({ viewport: { width: 1440, height: 1000 } });

  test("オフライン添付がロック・再読込・再接続後も保持され、外部URLへの無断通信は発生しない", async ({
    page,
    context,
  }) => {
    const externalRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("external-tracker.invalid")) {
        externalRequests.push(req.url());
      }
    });

    await openSample(page);
    await context.setOffline(true);
    try {
      const editor = page.getByLabel("ページ本文");
      await page.locator(".bn-trailing-block").click();
      await page.keyboard.type("/");
      await page.getByRole("listbox").getByRole("option", { name: /^画像/ }).click();

      const panel = page.locator(".bn-panel");
      await expect(panel).toBeVisible();
      await expect(panel.getByRole("tab", { name: "埋め込み" })).toHaveCount(0);

      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        panel.getByText("画像をアップロード", { exact: true }).click(),
      ]);
      await chooser.setFiles([
        { name: "offline-photo.png", mimeType: "image/png", buffer: TINY_PNG_BUFFER },
      ]);

      const statusBar = page.getByTestId("attachment-status-bar");
      await expect(statusBar).toContainText("再接続後に同期");
      const offlineImg = editor.getByRole("img", { name: "offline-photo.png", exact: true });
      await expect(offlineImg).toBeVisible();
      await expect(offlineImg).toHaveAttribute("src", /^blob:/u);
      await page.evaluate(() => window.dispatchEvent(new Event("veylo:flush")));

      // Lock, reload while still online (dev server), unlock, and verify attachment survives.
    } finally {
      await context.setOffline(false);
    }

    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await page.reload();
    await unlockPasskey(page);

    const restoredImg = page
      .getByLabel("ページ本文")
      .getByRole("img", { name: "offline-photo.png", exact: true });
    await expect(restoredImg).toBeVisible();
    await expect(restoredImg).toHaveAttribute("src", /^blob:/u);
    await expect(restoredImg).toHaveJSProperty("naturalWidth", 1);

    // Inject an external URL image block directly via vault updatePage and verify ZERO external requests.
    await page.evaluate(async (modulePath) => {
      const mod: unknown = await import(modulePath);
      function assertVaultClient(value: unknown): asserts value is typeof VaultClient {
        if (
          typeof value !== "object" ||
          value === null ||
          !("useVault" in value) ||
          !("updatePage" in value)
        ) {
          throw new Error(`Vault module ${modulePath} is unavailable`);
        }
      }
      assertVaultClient(mod);
      const first = mod.useVault.getState().items[0];
      await mod.updatePage(first.id, {
        blocks: [
          {
            type: "image",
            props: { url: "https://external-tracker.invalid/secret.png", name: "secret.png" },
          },
        ],
      });
    }, "/src/application/vault.client.ts");

    await expect(page.locator(".bn-attachment-blocked")).toContainText(
      "外部URLの自動読み込みは無効です",
    );
    expect(externalRequests).toEqual([]);
  });
});
