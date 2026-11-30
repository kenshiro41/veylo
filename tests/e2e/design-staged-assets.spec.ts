import { expect, test } from "@playwright/test";
import { trackAssets, waitForSettledAssets } from "./design-assets.fixture";
import { createVault, unlockPasskey } from "./veylo.fixture";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

test.describe("staged route, editor, and lazy-chunk verification", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("capture post-unlock route, editor initial mount, emoji picker, and notion import assets", async ({
    page,
    baseURL,
  }, info) => {
    test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
    await createVault(page);
    await expect(page.locator(".bn-editor")).toBeVisible();
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    const tracker = trackAssets(page, baseURL);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    const lockedGate = await waitForSettledAssets(page, tracker);
    expect(lockedGate.some((asset) => asset.includes("editor.client-"))).toBe(false);
    expect(lockedGate.some((asset) => asset.includes("emoji-data-"))).toBe(false);
    expect(lockedGate.some((asset) => asset.includes("notion-import.client-"))).toBe(false);

    await unlockPasskey(page);
    await expect(page.locator(".bn-editor")).toBeVisible();
    const afterUnlockEditor = await waitForSettledAssets(page, tracker);
    const editorDelta = afterUnlockEditor.filter((asset) => !lockedGate.includes(asset));
    expect(editorDelta.some((asset) => asset.includes("editor.client-"))).toBe(true);
    expect(editorDelta.some((asset) => /\/assets\/editor-[^/]+\.css$/u.test(asset))).toBe(true);
    expect(afterUnlockEditor.some((asset) => asset.includes("emoji-data-"))).toBe(false);
    expect(afterUnlockEditor.some((asset) => asset.includes("notion-import.client-"))).toBe(false);

    const block = page.locator(".bn-editor");
    await block.click();
    await page.keyboard.type(":sm");
    await expect
      .poll(() => [...tracker.loaded].some((asset) => asset.includes("emoji-data-")))
      .toBe(true);
    const afterEmojiPicker = await waitForSettledAssets(page, tracker);
    const emojiDelta = afterEmojiPicker.filter((asset) => !afterUnlockEditor.includes(asset));
    expect(emojiDelta.some((asset) => asset.includes("emoji-data-"))).toBe(true);

    await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
    await expect(page.getByLabel("Notionエクスポートファイル")).toBeVisible();
    const afterNotionImport = await waitForSettledAssets(page, tracker);
    const notionDelta = afterNotionImport.filter((asset) => !afterEmojiPicker.includes(asset));
    expect(notionDelta.some((asset) => asset.includes("notion-import.client-"))).toBe(true);

    await info.attach("staged-assets", {
      body: JSON.stringify(
        {
          viewport: 1280,
          stages: {
            lockedGate,
            afterUnlockEditor,
            editorDelta,
            afterEmojiPicker,
            emojiDelta,
            afterNotionImport,
            notionDelta,
          },
        },
        null,
        2,
      ),
      contentType: "application/json",
    });
  });
});
