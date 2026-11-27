import { expect, type Page, type Request, test } from "@playwright/test";
import { chooseLocalVault, passkey } from "./veylo.fixture";

test.use({ serviceWorkers: "block", reducedMotion: "reduce" });

function trackAssets(page: Page) {
  const pending = new Set<Request>();
  const failures: string[] = [];
  page.on("request", (request) => {
    if (/\.(js|css)$/u.test(new URL(request.url()).pathname)) pending.add(request);
  });
  page.on("response", (response) => {
    if (pending.has(response.request()) && response.status() >= 400) failures.push(response.url());
  });
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => {
    if (pending.delete(request)) failures.push(request.url());
  });
  return { pending, failures };
}

async function loadedAssets(page: Page, tracker: ReturnType<typeof trackAssets>) {
  await expect.poll(() => tracker.pending.size).toBe(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].every(
          (link) => link.sheet !== null,
        ),
      ),
    )
    .toBe(true);
  expect(tracker.failures).toEqual([]);
  return page.evaluate(() =>
    [
      ...new Set(
        performance
          .getEntriesByType("resource")
          .map((entry) => new URL(entry.name))
          .filter((url) => url.origin === location.origin && /\.(js|css)$/u.test(url.pathname))
          .map((url) => url.pathname),
      ),
    ].toSorted(),
  );
}

async function createBaselineVault(page: Page) {
  await passkey(page, true);
  await chooseLocalVault(page);
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("使い方");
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
    test("capture initial and editor assets and synthetic UI screenshots", async ({
      page,
    }, info) => {
      test.skip(!process.env.VEYLO_PWA_TEST, "Run against the production preview");
      const tracker = trackAssets(page);
      await page.goto("/");
      await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
      const initial = await loadedAssets(page, tracker);
      await info.attach("gate-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await toggleTheme(page, true);
      await info.attach("gate-dark", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      await toggleTheme(page, false);
      await createBaselineVault(page);
      await page.getByLabel("ページタイトル").fill("デザイン検証用メモ");
      await expect(page.locator(".bn-editor")).toBeVisible();
      await expect(page.locator(".bn-editor")).toHaveCSS("font-size", "16px");
      const editor = await loadedAssets(page, tracker);
      const additional = editor.filter((asset) => !initial.includes(asset));
      expect(initial.some((asset) => asset.endsWith(".js"))).toBe(true);
      expect(initial.some((asset) => asset.endsWith(".css"))).toBe(true);
      expect(editor).toEqual(expect.arrayContaining(initial));
      expect(additional.some((asset) => asset.endsWith(".js"))).toBe(true);
      expect(additional.some((asset) => asset.endsWith(".css"))).toBe(true);
      await info.attach("loaded-assets", {
        body: JSON.stringify({ initial, editor, additional }, null, 2),
        contentType: "application/json",
      });
      await info.attach("editor-light", {
        body: await page.screenshot({ animations: "disabled" }),
        contentType: "image/png",
      });
      if (viewport.width <= 960) {
        await page.getByRole("button", { name: "メニュー", exact: true }).click();
        await toggleTheme(page, true);
        await page.getByRole("button", { name: "メニューを閉じる", exact: true }).click();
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
