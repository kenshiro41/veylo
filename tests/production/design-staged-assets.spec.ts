import { expect, test } from "@playwright/test";
import { createVault, unlockPasskey } from "../fixtures/browser/veylo.fixture";
import { trackAssets, waitForSettledAssets } from "./design-assets.fixture";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

test.describe("staged route, editor, and lazy-chunk verification", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("capture post-unlock route, editor initial mount, emoji picker, and notion import assets", async ({
    page,
    baseURL,
  }, info) => {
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
    expect(lockedGate.some((asset) => asset.includes("revision-panel.client-"))).toBe(false);
    expect(lockedGate.some((asset) => asset.includes("temml-"))).toBe(false);

    await unlockPasskey(page);
    await expect(page.locator(".bn-editor")).toBeVisible();
    const afterUnlockEditor = await waitForSettledAssets(page, tracker);
    const editorDelta = afterUnlockEditor.filter((asset) => !lockedGate.includes(asset));
    expect(editorDelta.some((asset) => asset.includes("editor.client-"))).toBe(true);
    expect(editorDelta.some((asset) => /\/assets\/editor-[^/]+\.css$/u.test(asset))).toBe(true);
    expect(afterUnlockEditor.some((asset) => asset.includes("emoji-data-"))).toBe(false);
    expect(afterUnlockEditor.some((asset) => asset.includes("notion-import.client-"))).toBe(false);
    expect(afterUnlockEditor.some((asset) => asset.includes("revision-panel.client-"))).toBe(false);
    expect(afterUnlockEditor.some((asset) => asset.includes("temml-"))).toBe(false);

    await page.getByRole("button", { name: "変更履歴", exact: true }).click();
    await expect(page.getByTestId("history-list")).toBeVisible();
    const afterHistory = await waitForSettledAssets(page, tracker);
    const historyDelta = afterHistory.filter((asset) => !afterUnlockEditor.includes(asset));
    expect(historyDelta.some((asset) => asset.includes("revision-panel.client-"))).toBe(true);
    await page
      .getByRole("dialog", { name: "変更履歴" })
      .getByRole("button", { name: "閉じる", exact: true })
      .click();

    const block = page.locator(".bn-editor");
    await block.click();
    await page.keyboard.type(":sm");
    await expect
      .poll(() => [...tracker.loaded].some((asset) => asset.includes("emoji-data-")))
      .toBe(true);
    const afterEmojiPicker = await waitForSettledAssets(page, tracker);
    const emojiDelta = afterEmojiPicker.filter((asset) => !afterHistory.includes(asset));
    expect(emojiDelta.some((asset) => asset.includes("emoji-data-"))).toBe(true);

    await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
    await page
      .getByRole("button", { name: "Markdown・Obsidian・Notionからインポート", exact: true })
      .click();
    await expect(page.getByLabel("Markdown・Obsidian・Notionファイル")).toBeVisible();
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
            afterHistory,
            historyDelta,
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

for (const outcome of ["success", "close", "lock", "failure"] as const) {
  test(`isolates revision chunk ${outcome} from the open workspace`, async ({ page }) => {
    await createVault(page);
    const title = page.getByLabel("ページタイトル");
    await expect(title).toBeVisible();
    const original = await title.inputValue();
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await page.route("**/assets/revision-panel.client-*.js", async (route) => {
      requested.resolve();
      await release.promise;
      if (outcome === "failure") await route.abort();
      else await route.continue();
    });
    const trigger = page.getByRole("button", { name: "変更履歴", exact: true });
    await trigger.press("Enter");
    await requested.promise;
    const dialog = page.getByRole("dialog", { name: "変更履歴" });
    await expect(dialog.getByText("読み込んでいます…", { exact: true })).toBeVisible();
    const focused = page.locator(":focus");
    await expect(dialog.or(dialog.locator(":focus")).and(focused)).toHaveCount(1);
    const close = dialog.getByRole("button", { name: "閉じる", exact: true });
    try {
      if (outcome === "lock") {
        // Exercise the existing page lifecycle lock while the module request is pending.
        await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide")));
        await expect(
          page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
        ).toBeVisible();
        await expect(dialog).not.toBeVisible();
        release.resolve();
        await unlockPasskey(page);
        await expect(title).toHaveValue(original);
        await expect(dialog).not.toBeVisible();
        await trigger.press("Enter");
        await expect(page.getByTestId("history-list")).toBeVisible();
        await close.click();
        return;
      }
      if (outcome === "close") {
        await close.click();
        await expect(dialog).not.toBeVisible();
        await expect(trigger).toBeFocused();
        release.resolve();
        // Reopen to prove the delayed successful module load is usable.
        await trigger.press("Enter");
      } else {
        release.resolve();
      }

      if (outcome === "failure") {
        await expect(dialog.getByRole("alert")).toContainText("画面を読み込めませんでした");
      } else {
        await expect(page.getByTestId("history-list")).toBeVisible();
        await expect(dialog.or(dialog.locator(":focus")).and(focused)).toHaveCount(1);
      }
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(trigger).toBeFocused();
      await expect(title).toHaveValue(original);
      await expect(title).toBeEditable();
      await expect(page.locator(".bn-editor")).toBeVisible();
    } finally {
      release.resolve();
    }
  });
}
