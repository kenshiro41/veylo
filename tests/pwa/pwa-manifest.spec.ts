import { Buffer } from "node:buffer";
import { expect, test } from "@playwright/test";
import * as v from "valibot";

const manifestSchema = v.object({
  id: v.string(),
  name: v.string(),
  short_name: v.string(),
  description: v.string(),
  lang: v.string(),
  start_url: v.string(),
  scope: v.string(),
  display: v.string(),
  background_color: v.string(),
  theme_color: v.string(),
  orientation: v.optional(v.string()),
  shortcuts: v.optional(v.array(v.unknown())),
  icons: v.array(
    v.object({
      src: v.string(),
      sizes: v.string(),
      type: v.string(),
      purpose: v.string(),
    }),
  ),
});

function readPngSize(buffer: Buffer): { width: number; height: number } {
  const magic = buffer.subarray(0, 8).toString("hex");
  if (magic !== "89504e470d0a1a0a") throw new Error("Invalid PNG signature");
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

test("manifest, install icons, apple-touch-icon, and SW PNG exclusion meet compatibility contract", async ({
  page,
  context,
}) => {
  await page.goto("/");
  const manifestRes = await context.request.get("/manifest.webmanifest");
  expect(manifestRes.status()).toBe(200);
  const manifest = v.parse(manifestSchema, await manifestRes.json());
  expect(manifest.id).toBe("/");
  expect(manifest.start_url).toBe("/");
  expect(manifest.scope).toBe("/");
  expect(manifest.display).toBe("standalone");
  expect(manifest.description.length).toBeGreaterThan(0);
  expect(manifest.background_color).toBe("#f8faff");
  expect(manifest.theme_color).toBe("#f8faff");
  expect(manifest.orientation).toBeUndefined();
  expect(manifest.shortcuts).toBeUndefined();

  expect(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "any")).toBe(true);
  expect(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "any")).toBe(true);
  expect(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "maskable")).toBe(true);
  expect(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable")).toBe(true);

  for (const icon of manifest.icons) {
    const res = await context.request.get(icon.src);
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain(icon.type);
    if (icon.type === "image/png") {
      const { width, height } = readPngSize(Buffer.from(await res.body()));
      expect(`${width}x${height}`).toBe(icon.sizes);
    }
  }

  const appleIconHref = await page.locator('link[rel="apple-touch-icon"]').getAttribute("href");
  expect(appleIconHref).toBe("/apple-touch-icon.png");
  await expect(page.locator('meta[name="mobile-web-app-capable"]')).toHaveAttribute(
    "content",
    "yes",
  );
  await expect(page.locator('meta[name="apple-mobile-web-app-capable"]')).toHaveAttribute(
    "content",
    "yes",
  );
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute(
    "content",
    "default",
  );
  await expect(page.locator('meta[name="apple-mobile-web-app-title"]')).toHaveAttribute(
    "content",
    "Veylo",
  );
  const appleRes = await context.request.get("/apple-touch-icon.png");
  expect(appleRes.status()).toBe(200);
  expect(appleRes.headers()["content-type"]).toContain("image/png");
  expect(readPngSize(Buffer.from(await appleRes.body()))).toEqual({ width: 180, height: 180 });

  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((done) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => done(), { once: true }),
      );
    }
  });
  const cachedUrls = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const req of await (await caches.open(name)).keys()) urls.push(req.url);
    }
    return urls;
  });
  expect(cachedUrls.some((url) => url.endsWith(".png"))).toBe(false);
});

test("theme-color meta syncs dynamically and persists dark mode before paint without unsafe-inline CSP", async ({
  page,
}) => {
  const response = await page.goto("/");
  const csp = response?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("'sha256-");
  expect(csp.split("; ").find((part) => part.startsWith("script-src"))).not.toContain(
    "'unsafe-inline'",
  );

  await expect(page.locator("html")).toHaveAttribute("data-mode", "light");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#f8faff");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute(
    "content",
    "default",
  );

  await page.getByRole("button", { name: "テーマ切り替え", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", "#0d0d0d");
  await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveAttribute(
    "content",
    "black",
  );

  await page.reload({ waitUntil: "domcontentloaded" });
  const initialState = await page.evaluate(() => ({
    mode: document.documentElement.dataset.mode,
    themeColor: document.querySelector('meta[name="theme-color"]')?.getAttribute("content"),
    statusBarStyle: document
      .querySelector('meta[name="apple-mobile-web-app-status-bar-style"]')
      ?.getAttribute("content"),
  }));
  expect(initialState).toEqual({
    mode: "dark",
    themeColor: "#0d0d0d",
    statusBarStyle: "black",
  });
});
