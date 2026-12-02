import { expect, type Page, type Request } from "@playwright/test";

export function trackAssets(page: Page, baseURL: string | undefined) {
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

export async function waitForSettledAssets(page: Page, tracker: ReturnType<typeof trackAssets>) {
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
  return assets;
}
