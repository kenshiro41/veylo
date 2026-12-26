import { expect, type Page, test } from "@playwright/test";
import { prepareSavedSample } from "../fixtures/browser/ui-regression.fixture";
import { createVaultOnPage } from "../fixtures/browser/veylo.fixture";
import { verifyVisualEnvironment } from "./ui-visual-environment.fixture";

// Keep independent snapshots in one worker without skipping later cases after a failure.
test.describe.configure({ mode: "default" });

test.use({
  serviceWorkers: "block",
  reducedMotion: "reduce",
  locale: "ja-JP",
  timezoneId: "Asia/Tokyo",
  deviceScaleFactor: 1,
});

test.beforeAll(({ browser }, info) => {
  verifyVisualEnvironment(browser.version(), info.config.updateSnapshots === "all");
});

async function screenshot(page: Page, name: string) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    window.scrollTo(0, 0);
  });
  await page.mouse.move(0, 0);
  await expect(page).toHaveScreenshot(name, {
    animations: "disabled",
    caret: "hide",
    scale: "css",
    maxDiffPixels: 0,
  });
}

for (const layout of ["desktop", "mobile"] as const) {
  for (const theme of ["light", "dark"] as const) {
    test.describe(`${layout} ${theme}`, () => {
      test.use({
        viewport: layout === "desktop" ? { width: 1280, height: 900 } : { width: 390, height: 844 },
        isMobile: layout === "mobile",
        hasTouch: layout === "mobile",
        colorScheme: theme,
      });

      test("初期画面と架空メモの視覚回帰", async ({ page }) => {
        await page.clock.setFixedTime(new Date("2026-01-15T03:00:00.000Z"));
        await page.addInitScript((mode) => localStorage.setItem("veylo-theme", mode), theme);
        await page.goto("/");
        await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
        await page
          .locator('img[src="/icon.svg"]')
          .evaluate((image: HTMLImageElement) => image.decode());
        await screenshot(page, `gate-${layout}-${theme}.png`);

        await createVaultOnPage(page);
        await prepareSavedSample(page, layout === "mobile");
        await expect(page.locator("html")).toHaveAttribute("data-mode", theme);
        await screenshot(page, `editor-${layout}-${theme}.png`);
      });
    });
  }
}
