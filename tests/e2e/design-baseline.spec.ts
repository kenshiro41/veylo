import { expect, type Page, type Request, type TestInfo, test } from "@playwright/test";
import { createVault } from "./veylo.fixture";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

function trackAssets(page: Page, baseURL: string | undefined) {
  if (!baseURL) throw new Error("A production preview baseURL is required");
  const origin = new URL(baseURL).origin;
  const pending = new Set<Request>();
  const loaded = new Set<string>();
  const failures: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === origin && /\.(js|css)$/u.test(url.pathname)) pending.add(request);
  });
  page.on("response", (response) => {
    if (pending.has(response.request()) && response.status() >= 400) failures.push(response.url());
  });
  page.on("requestfinished", (request) => {
    if (pending.delete(request)) loaded.add(new URL(request.url()).pathname);
  });
  page.on("requestfailed", (request) => {
    if (pending.delete(request)) failures.push(request.url());
  });
  return { pending, loaded, failures };
}

async function captureAssets(
  page: Page,
  tracker: ReturnType<typeof trackAssets>,
  info: TestInfo,
  stage: "initial" | "editor",
) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].every(
          (link) => link.sheet !== null,
        ),
      ),
    )
    .toBe(true);
  await expect.poll(() => tracker.pending.size).toBe(0);
  expect(tracker.failures).toEqual([]);
  const assets = [...tracker.loaded].toSorted();
  expect(assets.some((asset) => asset.endsWith(".js"))).toBe(true);
  expect(assets.some((asset) => asset.endsWith(".css"))).toBe(true);
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("A fixed viewport is required");
  await info.attach("loaded-assets", {
    body: JSON.stringify({ viewport: viewport.width, stage, assets }, null, 2),
    contentType: "application/json",
  });
}

async function toggleTheme(page: Page, dark: boolean) {
  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-mode", dark ? "dark" : "light");
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test.describe(`design baseline ${viewport.width}px`, () => {
    test.use({ viewport });

    test("capture initial assets and synthetic UI screenshots", async ({ page, baseURL }, info) => {
      test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
      const tracker = trackAssets(page, baseURL);
      await page.goto("/");
      await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      await captureAssets(page, tracker, info, "initial");
      await info.attach("gate-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await toggleTheme(page, true);
      await info.attach("gate-dark", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    });

    test("capture editor journey assets and synthetic UI screenshots", async ({
      page,
      baseURL,
    }, info) => {
      test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
      const tracker = trackAssets(page, baseURL);
      await createVault(page);
      const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
      if (viewport.width <= 960 && (await closeMenu.isVisible())) await closeMenu.click();
      await expect(page.locator(".bn-editor")).toBeVisible();
      await expect(page.locator(".bn-editor")).toHaveCSS("font-size", "16px");
      const title = page.getByLabel("ページタイトル");
      await title.fill("デザイン検証用メモ");
      await title.blur();
      await expect(title).toHaveValue("デザイン検証用メモ");
      await captureAssets(page, tracker, info, "editor");
      await info.attach("editor-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      if (viewport.width <= 960) {
        await page.getByRole("button", { name: "メニュー", exact: true }).click();
        await toggleTheme(page, true);
        await closeMenu.click();
      } else {
        await toggleTheme(page, true);
      }
      await info.attach("editor-dark", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
    });
  });
}
