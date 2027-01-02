import { Buffer } from "node:buffer";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve as resolvePath } from "node:path";
import { test, expect } from "@playwright/test";
import { renderServiceWorker, stampShellHtml, writeShellAsset } from "../../apps/web/pwa";
import { chooseLocalVault, passkey, unlockPasskey } from "../fixtures/browser/veylo.fixture";
import { notionZip } from "../fixtures/notion-export";
import { requireValue } from "../fixtures/required";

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

function createSyntheticPreviousGeneration(currentClientDir: string) {
  const previousDir = mkdtempSync(join(tmpdir(), "veylo-pwa-prev-"));
  cpSync(currentClientDir, previousDir, { recursive: true });
  const indexPath = join(previousDir, "index.html");
  const originalHtml = readFileSync(indexPath, "utf8");
  const stylesMatch = originalHtml.match(/\/assets\/(styles-[A-Za-z0-9_-]+\.css)/u);
  const currentStylesName = requireValue(stylesMatch?.[1]);
  const legacyStylesName = "styles-legacyv1.css";
  const currentStylesPath = join(previousDir, "assets", currentStylesName);
  const legacyStylesPath = join(previousDir, "assets", legacyStylesName);
  renameSync(currentStylesPath, legacyStylesPath);
  writeFileSync(
    legacyStylesPath,
    `${readFileSync(legacyStylesPath, "utf8")}\nhtml{--veylo-pwa-css-generation:legacy;}\n`,
  );
  const replacedHtml = originalHtml.replaceAll(
    `/assets/${currentStylesName}`,
    `/assets/${legacyStylesName}`,
  );
  const { html: legacyHtml, generation } = stampShellHtml(previousDir, replacedHtml);
  writeFileSync(indexPath, legacyHtml);
  writeShellAsset(previousDir, legacyHtml, generation);
  writeFileSync(join(previousDir, "sw.js"), renderServiceWorker(previousDir, legacyHtml));
  return {
    previousDir,
    currentStylesPath: `/assets/${currentStylesName}`,
    legacyStylesPath: `/assets/${legacyStylesName}`,
  };
}

async function startSwitchableStaticServer(initialDir: string) {
  let activeDir = initialDir;
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    const candidate = join(activeDir, pathname === "/" ? "index.html" : pathname.slice(1));
    const isImmutable = pathname.startsWith("/assets/");
    if (isImmutable && !existsSync(candidate)) {
      res.writeHead(404, { "cache-control": "no-store", "content-type": "text/plain" });
      res.end("Not Found");
      return;
    }
    const filePath = existsSync(candidate) ? candidate : join(activeDir, "index.html");
    res.writeHead(200, {
      "cache-control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
      "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    });
    res.end(readFileSync(filePath));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server address");
  const { port } = address;
  return {
    origin: `http://localhost:${port}`,
    switchTo(nextDir: string) {
      activeDir = nextDir;
    },
    async close() {
      await new Promise<void>((resolveClose, rejectClose) =>
        server.close((error) => (error ? rejectClose(error) : resolveClose())),
      );
    },
  };
}

test("production assets preserve CSP and API navigation reaches the Worker", async ({
  page,
  request,
}) => {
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
    loader: false,
    loaderRan: undefined,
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
  await passkey(page, true);
  await chooseLocalVault(page);
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.getByLabel("ページタイトル").fill("PWA private note");
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), {
          once: true,
        }),
      );
    }
  });
  const cacheURLs = await page.evaluate(async () => {
    const urls: string[] = [];
    for (const name of await caches.keys()) {
      for (const request of await (await caches.open(name)).keys()) urls.push(request.url);
    }
    return urls;
  });
  expect(cacheURLs.some((url) => url.includes("/api/"))).toBe(false);
  expect(cacheURLs.some((url) => /\/assets\/ja-[^/]+\.js$/u.test(url))).toBe(true);
  expect(cacheURLs.some((url) => /\/assets\/en-[^/]+\.js$/u.test(url))).toBe(true);
  expect(cacheURLs.some((url) => /\/assets\/(?:ar|fa|he)-[^/]+\.js$/u.test(url))).toBe(false);
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await context.setOffline(true);
  const offline = requireValue(await page.reload());
  expect(offline.fromServiceWorker()).toBe(true);
  expect(offline.headers()["content-security-policy"]).toContain(
    "frame-src http://127.0.0.1:4318;",
  );
  expect(offline.headers()["content-security-policy"]).not.toContain("challenges.cloudflare.com");
  await expect(
    page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
  ).toBeVisible();
  await unlockPasskey(page);
  await expect(page.getByLabel("ページタイトル")).toHaveValue("PWA private note");
  await page.getByRole("button", { name: "オフライン利用" }).click();
  const availability = page.getByRole("dialog", { name: "オフライン利用" });
  await expect(availability.getByText("この端末で利用できます")).toBeVisible();
  await expect(availability.getByRole("button", { name: "本文と添付を取得" })).toHaveCount(0);
  await expect(
    availability.getByRole("listitem").filter({ hasText: "PWA private note" }),
  ).toContainText("未送信の変更があります");
  await expect(
    availability.getByRole("button", { name: "PWA private noteのキャッシュを解放" }),
  ).toBeDisabled();
  await availability.getByRole("button", { name: "閉じる" }).click();
  await expect(page.locator(".bn-editor")).toBeVisible();
  await expect(page.locator(".bn-editor")).toHaveCSS("font-size", "16px");
  await expect(page.locator(".bn-editor .bn-block-content").first()).toHaveCSS(
    "border-radius",
    "4px",
  );
  await page.locator(".bn-editor").click();
  await page.keyboard.type(":sm");
  await expect(page.locator(".bn-suggestion-menu, .bn-frimousse-picker").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "変更履歴", exact: true }).click();
  await page
    .getByRole("button", { name: /内容を確認/ })
    .first()
    .click();
  await expect(page.getByRole("region", { name: "本文" })).toBeVisible();
  await page
    .getByRole("dialog", { name: "変更履歴" })
    .getByRole("button", { name: "閉じる", exact: true })
    .click();
  await page.getByRole("button", { name: "設定とセキュリティ", exact: true }).click();
  await page
    .getByRole("button", { name: "Markdown・Obsidian・Notionからインポート", exact: true })
    .click();
  await page.getByLabel("Markdown・Obsidian・Notionファイル").setInputFiles({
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
  for (const path of ["/api", "/api?probe=1", "/api/health", "/device-approval#v2.invalid"]) {
    const apiPage = await context.newPage();
    await expect(apiPage.goto(path)).rejects.toThrow("net::ERR_INTERNET_DISCONNECTED");
    await apiPage.close();
  }
  await context.setOffline(false);
});

test("PWA cache generation update evicts old synthetic cache, switches controller, applies new CSS, and unlocks offline", async ({
  browser,
}) => {
  const currentClientDir = resolvePath("apps/web/.cloudflare/output/v1/workers/default/assets");
  const { previousDir, currentStylesPath, legacyStylesPath } =
    createSyntheticPreviousGeneration(currentClientDir);
  const server = await startSwitchableStaticServer(previousDir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(server.origin);
    await passkey(page, true);
    await chooseLocalVault(page);
    await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
    await expect(page.locator(".bn-editor")).toBeVisible();
    await page.getByLabel("ページタイトル").fill("PWA update profile note");
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise<void>((resolveReady) =>
          navigator.serviceWorker.addEventListener("controllerchange", () => resolveReady(), {
            once: true,
          }),
        );
      }
    });
    const oldCaches = await page.evaluate(() => caches.keys());
    expect(oldCaches).toHaveLength(1);
    const oldCacheName = requireValue(oldCaches[0]);
    expect(oldCacheName).toMatch(/^veylo-shell-[0-9a-f]{16}$/u);
    const oldCssState = await page.evaluate(() => ({
      generation: getComputedStyle(document.documentElement)
        .getPropertyValue("--veylo-pwa-css-generation")
        .trim(),
      stylesheets: [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(
        (link) => new URL(link.href).pathname,
      ),
    }));
    expect(oldCssState.generation).toBe("legacy");
    expect(oldCssState.stylesheets).toContain(legacyStylesPath);

    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    server.switchTo(currentClientDir);
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.getRegistration();
      if (!registration) throw new Error("Expected an active service worker registration");
      const updateFound = new Promise<ServiceWorker>((resolveFound, rejectFound) => {
        if (registration.installing) {
          resolveFound(registration.installing);
          return;
        }
        if (registration.waiting) {
          resolveFound(registration.waiting);
          return;
        }
        registration.addEventListener(
          "updatefound",
          () => {
            if (registration.installing) resolveFound(registration.installing);
            else rejectFound(new Error("updatefound fired without an installing worker"));
          },
          { once: true },
        );
      });
      await registration.update();
      const nextWorker = await updateFound;
      if (nextWorker.state === "redundant") {
        throw new Error("Updated service worker became redundant during install");
      }
      if (nextWorker.state !== "installed" && nextWorker.state !== "activated") {
        await new Promise<void>((resolveInstalled, rejectInstalled) => {
          const onStateChange = () => {
            if (nextWorker.state === "installed" || nextWorker.state === "activated") {
              nextWorker.removeEventListener("statechange", onStateChange);
              resolveInstalled();
            } else if (nextWorker.state === "redundant") {
              nextWorker.removeEventListener("statechange", onStateChange);
              rejectInstalled(new Error("Updated service worker became redundant before install"));
            }
          };
          nextWorker.addEventListener("statechange", onStateChange);
          onStateChange();
        });
      }
    });
    // Release the old controlled client without destroying the virtual WebAuthn authenticator.
    await page.goto("about:blank");
    await page.goto(server.origin);
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await page.evaluate(async (evictedCache) => {
      const registration = await navigator.serviceWorker.ready;
      const worker = registration.installing ?? registration.waiting ?? registration.active;
      if (!worker) throw new Error("Expected an updated service worker");
      await new Promise<void>((resolveActivated, rejectActivated) => {
        const onChange = () => {
          if (worker.state === "redundant") {
            cleanup();
            rejectActivated(new Error("Updated service worker became redundant during activation"));
          } else if (
            worker.state === "activated" &&
            navigator.serviceWorker.controller === worker
          ) {
            cleanup();
            resolveActivated();
          }
        };
        const cleanup = () => {
          worker.removeEventListener("statechange", onChange);
          navigator.serviceWorker.removeEventListener("controllerchange", onChange);
        };
        worker.addEventListener("statechange", onChange);
        navigator.serviceWorker.addEventListener("controllerchange", onChange);
        onChange();
      });
      if (registration.active !== worker || registration.waiting) {
        throw new Error("Updated service worker is not the active generation");
      }
      const names = await caches.keys();
      if (names.includes(evictedCache)) {
        throw new Error(`Expected old cache ${evictedCache} to be deleted after activation`);
      }
    }, oldCacheName);

    const newCaches = await page.evaluate(() => caches.keys());
    expect(newCaches).toHaveLength(1);
    const newCacheName = requireValue(newCaches[0]);
    expect(newCacheName).toMatch(/^veylo-shell-[0-9a-f]{16}$/u);
    expect(newCacheName).not.toBe(oldCacheName);

    const newCssState = await page.evaluate(() => ({
      generation: getComputedStyle(document.documentElement)
        .getPropertyValue("--veylo-pwa-css-generation")
        .trim(),
      stylesheets: [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(
        (link) => new URL(link.href).pathname,
      ),
    }));
    expect(newCssState.generation).toBe("");
    expect(newCssState.stylesheets).toContain(currentStylesPath);
    expect(newCssState.stylesheets).not.toContain(legacyStylesPath);

    await context.setOffline(true);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await unlockPasskey(page);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("PWA update profile note");
    await expect(page.locator(".bn-editor")).toBeVisible();
    await expect(page.locator(".bn-editor")).toHaveCSS("font-size", "16px");
    await expect(page.locator(".bn-editor .bn-block-content").first()).toHaveCSS(
      "border-radius",
      "4px",
    );
    const approvalPage = await context.newPage();
    await expect(approvalPage.goto(`${server.origin}/device-approval`)).rejects.toThrow(
      /net::ERR_/,
    );
    await approvalPage.close();
    await context.setOffline(false);
  } finally {
    await context.close();
    await server.close();
    rmSync(previousDir, { recursive: true, force: true });
  }
});

function renderLegacyNetworkFirstWorker(swSource: string) {
  const cacheMatch = swSource.match(/const CACHE = '(veylo-shell-[0-9a-f]{16})';/u);
  const assetsMatch = swSource.match(/const ASSETS = (\[[^\]]*\]);/u);
  const cacheName = requireValue(cacheMatch?.[1]);
  const assetsJson = requireValue(assetsMatch?.[1]);
  return `
const CACHE = '${cacheName}';
const ASSETS = ${assetsJson};
self.addEventListener('install', event => event.waitUntil((async () => {
  const cache = await caches.open(CACHE);
  await cache.addAll([...ASSETS, new Request('/', {cache: 'reload'})]);
})()));
self.addEventListener('activate', event => event.waitUntil((async () => {
  for (const name of await caches.keys()) if (name.startsWith('veylo-shell-') && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname === '/api' || url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(async () => (await (await caches.open(CACHE)).match('/', {ignoreVary: true})) ?? Response.error()));
  } else if (ASSETS.includes(url.pathname)) {
    event.respondWith(caches.open(CACHE).then(async cache => await cache.match(url.pathname, {ignoreVary: true}) || fetch(event.request)));
  }
});
`;
}

test("network-first legacy worker serves the updated approval receipt document online", async ({
  browser,
}) => {
  const clientDir = resolvePath("apps/web/.cloudflare/output/v1/workers/default/assets");
  const { previousDir } = createSyntheticPreviousGeneration(clientDir);
  const swPath = join(previousDir, "sw.js");
  writeFileSync(swPath, renderLegacyNetworkFirstWorker(readFileSync(swPath, "utf8")));
  const server = await startSwitchableStaticServer(previousDir);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(server.origin);
    await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
    await page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await expect
      .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
      .toBe(true);
    server.switchTo(clientDir);
    const token = "A".repeat(43);
    await page.goto(`${server.origin}/device-approval#v2.${token}.${token}`);
    await expect(page).toHaveURL(`${server.origin}/`);
    await expect(page.getByRole("button", { name: "新しく始める", exact: true })).toBeVisible();
  } finally {
    await context.close();
    await server.close();
    rmSync(previousDir, { recursive: true, force: true });
  }
});
