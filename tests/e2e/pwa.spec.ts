import { Buffer } from "node:buffer";
import { test, expect } from "@playwright/test";
import { notionZip } from "../fixtures/notion-export";
import { requireValue } from "../fixtures/required";
import { chooseLocalVault } from "./veylo.fixture";
test("production assets preserve CSP and API navigation reaches the Worker", async ({
  page,
  request,
}) => {
  test.skip(!process.env.VEYLO_PWA_TEST, "Run bun run test:pwa against the production preview");
  const response = await page.goto("/");
  const csp = requireValue(response).headers()["content-security-policy"];
  expect(csp).toContain("'sha256-");
  expect(csp.split("; ").find((part) => part.startsWith("script-src"))).not.toContain(
    "'unsafe-inline'",
  );
  await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  await page.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: "document.documentElement.dataset.externalScriptRan = 'yes';",
    }),
  );
  const scripts = await page.evaluate(async () => {
    const head = document.head;
    const load = (src: string) =>
      new Promise<boolean>((resolve) => {
        const script = document.createElement("script");
        script.src = src;
        script.addEventListener("load", () => {
          script.remove();
          resolve(true);
        });
        script.addEventListener("error", () => {
          script.remove();
          resolve(false);
        });
        head.appendChild(script);
      });

    const inline = document.createElement("script");
    inline.textContent = "document.documentElement.dataset.inlineScriptRan = 'yes';";
    document.head.appendChild(inline);
    inline.remove();
    const button = document.createElement("button");
    button.setAttribute("onclick", "document.documentElement.dataset.eventHandlerRan = 'yes';");
    document.body.appendChild(button);
    button.click();
    button.remove();
    const untrustedPath = await load("https://challenges.cloudflare.com/untrusted.js");
    const blob = URL.createObjectURL(new Blob([inline.textContent], { type: "text/javascript" }));
    const blobScript = await load(blob);
    URL.revokeObjectURL(blob);
    const injectedRan = ["externalScriptRan", "inlineScriptRan", "eventHandlerRan"].some(
      (key) => document.documentElement.dataset[key] === "yes",
    );
    const loader = await load(
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit",
    );
    return {
      untrustedPath,
      blobScript,
      injectedRan,
      loader,
      loaderRan: document.documentElement.dataset.externalScriptRan,
    };
  });
  expect(scripts).toEqual({
    untrustedPath: false,
    blobScript: false,
    injectedRan: false,
    loader: true,
    loaderRan: "yes",
  });
  const health = await page.goto("/api/health");
  expect(requireValue(health).headers()["content-type"]).toContain("application/json");
  expect(await requireValue(health).json()).toEqual({ ok: true });
  const missing = await request.get("/api/missing");
  expect(missing.status()).toBe(403);
  expect(missing.headers()["content-type"]).toContain("application/json");
  const root = await request.get("/api");
  expect(root.status()).toBeGreaterThanOrEqual(400);
  expect(root.headers()["content-type"]).not.toContain("text/html");
});
test("PWA shell reloads offline without caching API responses", async ({ page, context }) => {
  test.skip(!process.env.VEYLO_PWA_TEST, "Run bun run test:pwa against the production preview");
  await page.goto("/");
  const asset = requireValue(
    await page.locator('link[href^="/assets/"]').first().getAttribute("href"),
  );
  const assetResponse = await context.request.get(asset);
  expect(assetResponse.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  const deepLinkResponse = await context.request.get("/workspace-test/pages/page-test");
  expect(deepLinkResponse.status()).toBe(200);
  expect(deepLinkResponse.headers()["content-type"]).toContain("text/html");
  expect(deepLinkResponse.headers()["cache-control"]).toBe("no-cache");
  const swResponse = await context.request.get("/sw.js");
  expect(swResponse.status()).toBe(200);
  expect(swResponse.headers()["cache-control"]).toBe("no-cache");
  await chooseLocalVault(page);
  await page.getByLabel("マスターパスワード", { exact: true }).fill("offline production password");
  await page.getByLabel("マスターパスワード（確認）").fill("offline production password");
  await page.getByRole("button", { name: "保管庫をつくる", exact: true }).click();
  await page.getByRole("button", { name: "安全な場所に保管しました", exact: true }).click();
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.getByLabel("ページタイトル").fill("PWA private note");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller)
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        }),
      );
  });
  const cacheURLs = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys())
      for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    return urls;
  });
  expect(cacheURLs.some((url) => url.includes("/api/"))).toBe(false);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole("heading", { name: "保管庫を開く", exact: true })).toBeVisible();
  await page.getByLabel("マスターパスワード", { exact: true }).fill("offline production password");
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("PWA private note");
  await expect(page.locator(".bn-editor")).toBeVisible();
  await expect(page.locator(".bn-editor")).toHaveCSS("font-size", "16px");
  await expect(page.locator(".bn-editor .bn-block-content").first()).toHaveCSS(
    "border-radius",
    "4px",
  );
  await page.getByRole("button", { name: "Notionからインポート", exact: true }).click();
  await page.getByLabel("Notionエクスポートファイル").setInputFiles({
    name: "notion.zip",
    mimeType: "application/zip",
    buffer: Buffer.from(notionZip()),
  });
  await expect(
    page.getByText("4ページ・2件の添付を追加します。既存のページは変更しません。", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "インポート", exact: true }).click();
  await expect(page.getByLabel("ページタイトル")).toHaveValue("仕事");
  await expect(page.locator(".bn-editor")).toContainText("移行テストの本文");
  for (const path of ["/api", "/api?probe=1", "/api/health"]) {
    const apiPage = await context.newPage();
    await expect(apiPage.goto(path)).rejects.toThrow("net::ERR_INTERNET_DISCONNECTED");
    await apiPage.close();
  }
  await context.setOffline(false);
});
