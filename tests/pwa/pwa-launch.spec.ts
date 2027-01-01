import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import * as v from "valibot";
import { chooseLocalVault, passkey, unlockPasskey } from "../fixtures/browser/veylo.fixture";

const CONTENT_TYPES: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff2": "font/woff2",
};

test("warm SW reload serves shell and core assets from Cache Storage without origin asset fetches", async ({
  browser,
}) => {
  const clientDir = resolve("apps/web/.cloudflare/output/v1/workers/default/assets");
  const requestedPaths: string[] = [];
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    requestedPaths.push(pathname);
    const candidate = join(clientDir, pathname === "/" ? "index.html" : pathname.slice(1));
    const isImmutable = pathname.startsWith("/assets/");
    if (isImmutable && !existsSync(candidate)) {
      res.writeHead(404, { "cache-control": "no-store", "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const filePath = existsSync(candidate) ? candidate : join(clientDir, "index.html");
    res.writeHead(200, {
      "cache-control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
      "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    });
    res.end(readFileSync(filePath));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const origin = `http://localhost:${address.port}`;

  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  try {
    await page.goto(origin);
    await passkey(page, true);
    await chooseLocalVault(page);
    await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
    await expect(page.locator(".bn-editor")).toBeVisible();
    await page.getByLabel("ページタイトル").fill("Warm launch note");
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((done) =>
          navigator.serviceWorker.addEventListener("controllerchange", () => done(), {
            once: true,
          }),
        );
      }
    });
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    requestedPaths.length = 0;
    await page.reload({ waitUntil: "load" });
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await unlockPasskey(page);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("Warm launch note");
    await expect(page.locator(".bn-editor")).toBeVisible();

    const assetOrShellRequests = requestedPaths.filter((path) => path !== "/sw.js");
    expect(assetOrShellRequests).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done())));
  }
});

test("precache budget keeps the approval scanner and optional emoji locales on demand", () => {
  const clientDir = resolve("apps/web/.cloudflare/output/v1/workers/default/assets");
  const swSource = readFileSync(join(clientDir, "sw.js"), "utf8");
  const assetsMatch = swSource.match(/const ASSETS = (\[.*?\]);/u);
  const optionalMatch = swSource.match(/const OPTIONAL_ASSETS = (\[.*?\]);/u);
  if (!assetsMatch?.[1] || !optionalMatch?.[1]) {
    throw new Error("Expected ASSETS and OPTIONAL_ASSETS arrays in sw.js");
  }
  const assets = v.parse(v.array(v.string()), JSON.parse(assetsMatch[1]));
  const optional = v.parse(v.array(v.string()), JSON.parse(optionalMatch[1]));
  const totalBytes = assets.reduce(
    (sum, pathname) => sum + readFileSync(join(clientDir, pathname.slice(1))).byteLength,
    0,
  );
  // Pre-optimization baseline was 65 JS/CSS files + 2 static shell (~5.88 MB raw);
  // required precache includes offline math (temml) and Markdown/Vault import-export while excluding ~2.96 MB of optional emoji locales.
  expect(assets.length).toBeLessThanOrEqual(50);
  expect(totalBytes).toBeLessThan(4_000_000);
  expect(assets.some((p) => /\/assets\/ja-[^/]+\.js$/u.test(p))).toBe(true);
  expect(assets.some((p) => /\/assets\/en-[^/]+\.js$/u.test(p))).toBe(true);
  expect(optional.some((p) => p.startsWith("/assets/device-approval-camera.client-"))).toBe(true);
  expect(assets.some((p) => p.startsWith("/assets/device-approval-payload.client-"))).toBe(true);
  expect(optional.length).toBeGreaterThanOrEqual(20);
  expect(assets.filter((p) => optional.includes(p))).toEqual([]);
});
