import { expect, type Page, test } from "@playwright/test";
import { createVault } from "./veylo.fixture";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

async function loadedAssets(page: Page) {
  return page.evaluate(() =>
    [
      ...new Set(
        performance
          .getEntriesByType("resource")
          .map((entry) => new URL(entry.name))
          .filter((url) => url.origin === location.origin && /\.(js|css)$/u.test(url.pathname))
          .map((url) => url.pathname),
      ),
    ].sort(),
  );
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`design baseline ${viewport.width}px`, () => {
    test.use({ viewport });
    test("capture initial and editor assets and synthetic UI screenshots", async ({ page }, info) => {
      test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
      await page.goto("/");
      await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
      const initial = await loadedAssets(page);
      await info.attach("gate-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await createVault(page);
      await page.getByLabel("ページタイトル").fill("デザイン検証用メモ");
      await expect(page.locator(".bn-editor")).toBeVisible();
      const editor = await loadedAssets(page);
      expect(initial.length).toBeGreaterThan(0);
      expect(editor.length).toBeGreaterThan(0);
      await info.attach("loaded-assets", {
        body: JSON.stringify({ initial, editor, additional: editor.filter((asset) => !initial.includes(asset)) }, null, 2),
        contentType: "application/json",
      });
      await info.attach("editor-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
      await expect(page.locator(".app")).toHaveClass(/\bdark\b/u);
      await info.attach("editor-dark", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    });
  });
}
