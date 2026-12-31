import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve as resolvePath } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import {
  renderServiceWorker,
  shellAssetPath,
  stampShellHtml,
  writeShellAsset,
} from "../../apps/web/pwa";
import {
  chooseLocalVault,
  passkey,
  unlockPasskey,
  unlockWithRecovery,
} from "../fixtures/browser/veylo.fixture";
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

interface GenerationBundle {
  dir: string;
  generation: string;
  stylesPath: string;
  cleanup: boolean;
}

function readGenerationFromSw(dir: string): string {
  const sw = readFileSync(join(dir, "sw.js"), "utf8");
  const match = sw.match(/const (?:GENERATION = '|CACHE = 'veylo-shell-)([0-9a-f]{16})'/u);
  return requireValue(match?.[1]);
}

function readStylesPath(dir: string): string {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const match = html.match(/\/assets\/(styles-[A-Za-z0-9_-]+\.css)/u);
  return `/assets/${requireValue(match?.[1])}`;
}

function renderLegacyNetworkFirstWorker(swSource: string): string {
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

function createSyntheticGeneration(
  baseDir: string,
  tag: string,
  options: { legacy?: boolean } = {},
): GenerationBundle {
  const dir = mkdtempSync(join(tmpdir(), `veylo-pwa-${tag}-`));
  cpSync(baseDir, dir, { recursive: true });
  const indexPath = join(dir, "index.html");
  const originalHtml = readFileSync(indexPath, "utf8");
  const stylesMatch = originalHtml.match(/\/assets\/(styles-[A-Za-z0-9_-]+\.css)/u);
  const currentStyles = requireValue(stylesMatch?.[1]);
  const nextStyles = `styles-${tag}.css`;
  renameSync(join(dir, "assets", currentStyles), join(dir, "assets", nextStyles));
  writeFileSync(
    join(dir, "assets", nextStyles),
    `${readFileSync(join(dir, "assets", nextStyles), "utf8")}\nhtml{--veylo-pwa-gen:${tag};}\n`,
  );
  const updatedHtml = originalHtml.replaceAll(`/assets/${currentStyles}`, `/assets/${nextStyles}`);
  const stamped = stampShellHtml(dir, updatedHtml);
  const htmlToWrite = options.legacy ? updatedHtml : stamped.html;
  writeFileSync(indexPath, htmlToWrite);
  if (!options.legacy) writeShellAsset(dir, htmlToWrite, stamped.generation);
  const swSource = renderServiceWorker(dir, htmlToWrite);
  writeFileSync(
    join(dir, "sw.js"),
    options.legacy ? renderLegacyNetworkFirstWorker(swSource) : swSource,
  );
  return {
    dir,
    generation: readGenerationFromSw(dir),
    stylesPath: `/assets/${nextStyles}`,
    cleanup: true,
  };
}

function loadGenerations() {
  const envBuilds = process.env.VEYLO_PWA_REAL_BUILDS;
  if (envBuilds) {
    const dirs = envBuilds.split(",").map((entry) => resolvePath(entry.trim()));
    const [d0, d1, d2, d3] = dirs;
    if (!d0 || !d1 || !d2 || !d3 || dirs.length !== 4) {
      throw new Error("VEYLO_PWA_REAL_BUILDS must list 4 directories");
    }
    const loadBundle = (dir: string): GenerationBundle => ({
      dir,
      generation: readGenerationFromSw(dir),
      stylesPath: readStylesPath(dir),
      cleanup: false,
    });
    return {
      legacy: loadBundle(d0),
      gen1: loadBundle(d1),
      gen2: loadBundle(d2),
      gen3: loadBundle(d3),
      cleanupAll: () => {},
    };
  }
  const baseDir = resolvePath("apps/web/.cloudflare/output/v1/workers/default/assets");
  const legacy = createSyntheticGeneration(baseDir, "gen0", { legacy: true });
  const gen1: GenerationBundle = {
    dir: baseDir,
    generation: readGenerationFromSw(baseDir),
    stylesPath: readStylesPath(baseDir),
    cleanup: false,
  };
  const gen2 = createSyntheticGeneration(baseDir, "gen2");
  const gen3 = createSyntheticGeneration(baseDir, "gen3");
  return {
    legacy,
    gen1,
    gen2,
    gen3,
    cleanupAll: () => {
      rmSync(legacy.dir, { recursive: true, force: true });
      rmSync(gen2.dir, { recursive: true, force: true });
      rmSync(gen3.dir, { recursive: true, force: true });
    },
  };
}

type FaultHandler = (
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<boolean> | boolean;

async function startTestServer(initialDir: string) {
  let activeDir = initialDir;
  let fault: FaultHandler | null = null;
  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (fault && (await fault(pathname, req, res))) return;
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
  };
  const server = createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    origin: `http://localhost:${address.port}`,
    switchTo(dir: string) {
      activeDir = dir;
    },
    setFault(next: FaultHandler | null) {
      fault = next;
    },
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

async function createLocalVaultWithNote(page: Page, title: string): Promise<string> {
  await passkey(page, true);
  await chooseLocalVault(page);
  const recoveryKey = await page.getByTestId("recovery-key").innerText();
  await page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.getByLabel("ページタイトル").fill(title);
  await page.getByLabel("ページタイトル").blur();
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
  return recoveryKey;
}

async function triggerSwUpdate(page: Page) {
  await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) throw new Error("Expected SW registration");
    await reg.update();
  });
}

async function countOutboxEntries(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const dbName = dbs.find((db) => db.name?.startsWith("veylo-account-"))?.name;
    if (!dbName) return 0;
    return new Promise<number>((resolve, reject) => {
      const req = indexedDB.open(dbName);
      req.addEventListener("error", () => reject(req.error));
      req.addEventListener("success", () => {
        const db = req.result;
        const tx = db.transaction("queue", "readonly");
        const count = tx.objectStore("queue").count();
        count.addEventListener("success", () => {
          db.close();
          resolve(count.result);
        });
        count.addEventListener("error", () => {
          db.close();
          reject(count.error);
        });
      });
    });
  });
}

test("legacy SW serving new HTML aligns controller without reload and works offline", async ({
  browser,
}) => {
  const { legacy: legacyGen, gen1: nextGen, cleanupAll } = loadGenerations();
  const server = await startTestServer(legacyGen.dir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(server.origin);
    await createLocalVaultWithNote(page, "Legacy transition note");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    server.switchTo(nextGen.dir);
    await page.goto(server.origin);
    await page.evaluate(() => {
      document.documentElement.dataset.noReloadMarker = "kept";
    });
    await expect
      .poll(async () => page.evaluate(() => caches.keys()))
      .toContain(`veylo-shell-${nextGen.generation}`);
    await expect
      .poll(async () =>
        page.evaluate(() =>
          navigator.serviceWorker.getRegistration().then((r) => Boolean(r?.waiting)),
        ),
      )
      .toBe(false);
    expect(await page.evaluate(() => document.documentElement.dataset.noReloadMarker)).toBe("kept");

    await context.setOffline(true);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await unlockPasskey(page);
    await expect(page.getByLabel("ページタイトル")).toHaveValue("Legacy transition note");
    await page.getByRole("button", { name: "変更履歴", exact: true }).click();
    await expect(page.getByTestId("history-list")).toBeVisible();
    for (const path of ["/api/health", "/device-approval#v2.invalid"]) {
      const probe = await context.newPage();
      await expect(probe.goto(`${server.origin}${path}`)).rejects.toThrow(/net::ERR_/u);
      await probe.close();
    }
    await context.setOffline(false);
  } finally {
    await context.close();
    await server.close();
    cleanupAll();
  }
});

test("multi-tab update retains active old generation, handles consecutive updates and rollback", async ({
  browser,
}) => {
  const { gen1: genA, gen2: genB, gen3: genC, cleanupAll } = loadGenerations();
  const server = await startTestServer(genA.dir);
  const context = await browser.newContext();
  const tab1 = await context.newPage();
  const tab2 = await context.newPage();
  try {
    await tab1.goto(server.origin);
    await createLocalVaultWithNote(tab1, "Multi-tab note");
    await tab1.getByRole("button", { name: "ロック", exact: true }).click();
    await tab2.goto(server.origin);
    await expect(
      tab2.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    // Update from genA -> genB via tab2 while tab1 stays on genA.
    server.switchTo(genB.dir);
    await triggerSwUpdate(tab2);
    const banner2 = tab2.getByTestId("app-update-banner");
    await expect(banner2).toBeVisible();
    expect(await banner2.textContent()).not.toContain("Multi-tab note");
    await banner2.getByRole("button", { name: "更新する", exact: true }).click();
    await expect(tab2.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genB.generation,
    );
    await expect(
      tab2.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();

    // tab1 must not auto-reload and genA cache must remain for tab1's lazy chunks.
    await expect(
      tab1.getByTestId("app-update-banner").getByRole("button", { name: "再読み込み" }),
    ).toBeVisible();
    const cachesAfterB = await tab1.evaluate(() => caches.keys());
    expect(cachesAfterB).toContain(`veylo-shell-${genA.generation}`);
    expect(cachesAfterB).toContain(`veylo-shell-${genB.generation}`);

    // Consecutive update genB -> genC while tab1 still on genA.
    server.switchTo(genC.dir);
    await triggerSwUpdate(tab2);
    await tab2.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }).click();
    await expect(tab2.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genC.generation,
    );
    await expect
      .poll(async () => tab2.evaluate(() => caches.keys()))
      .not.toContain(`veylo-shell-${genB.generation}`);
    const cachesAfterC = await tab2.evaluate(() => caches.keys());
    expect(cachesAfterC).toContain(`veylo-shell-${genA.generation}`);
    expect(cachesAfterC).toContain(`veylo-shell-${genC.generation}`);

    // tab1 can still unlock and lazy-load history from its retained genA cache offline!
    await context.setOffline(true);
    await unlockPasskey(tab1);
    await expect(tab1.getByLabel("ページタイトル")).toHaveValue("Multi-tab note");
    await tab1.getByRole("button", { name: "変更履歴", exact: true }).click();
    await expect(tab1.getByTestId("history-list")).toBeVisible();
    await tab1
      .getByRole("dialog", { name: "変更履歴" })
      .getByRole("button", { name: "閉じる", exact: true })
      .click();
    await tab1.getByRole("button", { name: "ロック", exact: true }).click();
    await context.setOffline(false);

    // Reload tab1 to genC -> genA cache is pruned.
    await tab1.getByTestId("app-update-banner").getByRole("button", { name: "再読み込み" }).click();
    await expect(tab1.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genC.generation,
    );
    await expect
      .poll(async () => tab1.evaluate(() => caches.keys()))
      .toEqual([`veylo-shell-${genC.generation}`]);

    // Rollback genC -> genB works safely via normal update banner.
    server.switchTo(genB.dir);
    await triggerSwUpdate(tab1);
    await expect(
      tab1.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }),
    ).toBeVisible();
    await tab1.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }).click();
    await expect(tab1.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genB.generation,
    );
  } finally {
    await context.close();
    await server.close();
    cleanupAll();
  }
});

test("mid-deploy 404, HTML misdelivery, and HTML generation mismatch fail safely and recover on retry", async ({
  browser,
}) => {
  const { gen1: genA, gen2: genB, cleanupAll } = loadGenerations();
  const server = await startTestServer(genA.dir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(server.origin);
    await createLocalVaultWithNote(page, "Fault resilience note");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    server.switchTo(genB.dir);

    const isNewGenAsset = (pathname: string) =>
      pathname.startsWith("/assets/") && !existsSync(join(genA.dir, pathname.slice(1)));
    const faults: FaultHandler[] = [
      (pathname, _req, res) => {
        if (!isNewGenAsset(pathname)) return false;
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("Not Found");
        return true;
      },
      (pathname, _req, res) => {
        if (!isNewGenAsset(pathname)) return false;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body>wrong</body></html>");
        return true;
      },
      (pathname, _req, res) => {
        if (pathname !== shellAssetPath(genB.generation)) return false;
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        res.end(readFileSync(join(genA.dir, "index.html")));
        return true;
      },
    ];

    for (const handler of faults) {
      server.setFault(handler);
      await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.getRegistration();
        if (!reg) throw new Error("Expected SW registration");
        const failed = new Promise<void>((resolve, reject) => {
          const watch = (worker: ServiceWorker) => {
            const onChange = () => {
              if (worker.state === "redundant") {
                worker.removeEventListener("statechange", onChange);
                resolve();
              } else if (worker.state === "installed") {
                worker.removeEventListener("statechange", onChange);
                reject(new Error("Faulty update unexpectedly installed"));
              }
            };
            worker.addEventListener("statechange", onChange);
            onChange();
          };
          reg.addEventListener(
            "updatefound",
            () => {
              if (reg.installing) watch(reg.installing);
            },
            { once: true },
          );
        });
        await reg.update();
        await failed;
      });
      await expect(page.getByTestId("app-update-banner")).toContainText(
        "アプリを更新できませんでした",
      );
      await expect
        .poll(() => page.evaluate(() => caches.keys()))
        .toEqual([`veylo-shell-${genA.generation}`]);
    }

    server.setFault(null);
    await page.getByTestId("app-update-banner").getByRole("button", { name: "再試行" }).click();
    await expect(
      page.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }),
    ).toBeVisible();
  } finally {
    await context.close();
    await server.close();
    cleanupAll();
  }
});

test("defers update while save fails, preserves edits and encrypted outbox across update", async ({
  browser,
}) => {
  const { gen1: genA, gen2: genB, cleanupAll } = loadGenerations();
  const server = await startTestServer(genA.dir);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await page.goto(server.origin);
    await createLocalVaultWithNote(page, "Deferred update note");
    server.switchTo(genB.dir);
    await triggerSwUpdate(page);
    await expect(
      page.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }),
    ).toBeVisible();

    await page.evaluate(() => {
      const descriptor = Object.getOwnPropertyDescriptor(IDBObjectStore.prototype, "put");
      const origPut: unknown = descriptor?.value;
      if (typeof origPut !== "function") throw new Error("Missing IDBObjectStore.put");
      document.documentElement.dataset.failIdbPut = "1";
      Object.defineProperty(IDBObjectStore.prototype, "put", {
        configurable: true,
        writable: true,
        value(...args: unknown[]) {
          if (document.documentElement.dataset.failIdbPut === "1") {
            throw new DOMException("Injected storage failure", "QuotaExceededError");
          }
          return Reflect.apply(origPut, this, args) as unknown;
        },
      });
    });
    const editor = page.locator(".bn-editor");
    await editor.click();
    await page.keyboard.type("Edited while waiting");
    await expect(page.getByRole("alert").filter({ hasText: "保存領域が不足" })).toBeVisible();
    // Only dismiss warnings after observing the failed edit. The update flush may warn again.
    const dismissError = page.getByRole("button", { name: "エラーを閉じる", exact: true });
    await page.addLocatorHandler(dismissError, async () => {
      await expect(page.getByRole("alert")).toContainText("保存領域が不足しています");
      await dismissError.click();
    });
    await expect(page.getByTestId("app-update-banner")).toBeVisible();
    await page.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }).click();
    await expect(page.getByTestId("app-update-banner")).toContainText(
      "保存に失敗したため更新を延期しました",
    );
    await expect(editor).toContainText("Edited while waiting");

    await page.evaluate(() => {
      document.documentElement.dataset.failIdbPut = "0";
    });
    await page.getByTestId("sync-status-button").click();
    await page.getByRole("button", { name: "保存を再試行", exact: true }).click();
    await expect.poll(() => countOutboxEntries(page)).toBeGreaterThan(0);
    const outboxBefore = await countOutboxEntries(page);

    await page.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }).click();
    await expect(page.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genB.generation,
    );
    await expect(
      page.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    expect(await countOutboxEntries(page)).toBe(outboxBefore);
    await unlockPasskey(page);
    await expect(page.locator(".bn-editor")).toContainText("Edited while waiting");
  } finally {
    await context.close();
    await server.close();
    cleanupAll();
  }
});

test("abrupt close mid-install cleans staging cache and resumes cleanly offline", async ({
  browser,
}) => {
  const { gen1: genA, gen2: genB, cleanupAll } = loadGenerations();
  const server = await startTestServer(genA.dir);
  const context = await browser.newContext();
  const page = await context.newPage();
  const stall = Promise.withResolvers<void>();
  let stalled = false;
  try {
    await page.goto(server.origin);
    const recoveryKey = await createLocalVaultWithNote(page, "Resume after kill note");
    await page.getByRole("button", { name: "ロック", exact: true }).click();
    server.switchTo(genB.dir);
    server.setFault(async (pathname, _req, res) => {
      if (
        !pathname.startsWith("/assets/") ||
        existsSync(join(genA.dir, pathname.slice(1))) ||
        stalled
      ) {
        return false;
      }
      stalled = true;
      await stall.promise;
      res.writeHead(500);
      res.end("aborted");
      return true;
    });
    await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg?.update();
    });
    await expect
      .poll(async () =>
        page.evaluate(() =>
          caches.keys().then((keys) => keys.some((k) => k.startsWith("veylo-shell-staging-"))),
        ),
      )
      .toBe(true);

    await page.close({ runBeforeUnload: false });
    server.setFault(null);
    stall.resolve();

    const resumed = await context.newPage();
    await resumed.goto(server.origin);
    await expect(
      resumed.getByRole("heading", { name: "保管庫のロックを解除", exact: true }),
    ).toBeVisible();
    await triggerSwUpdate(resumed);
    await expect(
      resumed.getByTestId("app-update-banner").getByRole("button", { name: "更新する" }),
    ).toBeVisible();
    await resumed
      .getByTestId("app-update-banner")
      .getByRole("button", { name: "更新する" })
      .click();
    await expect(resumed.locator('meta[name="veylo-generation"]')).toHaveAttribute(
      "content",
      genB.generation,
    );
    await expect
      .poll(async () => resumed.evaluate(() => caches.keys()))
      .toEqual([`veylo-shell-${genB.generation}`]);

    await context.setOffline(true);
    await resumed.reload();
    await unlockWithRecovery(resumed, recoveryKey);
    await expect(resumed.getByLabel("ページタイトル")).toHaveValue("Resume after kill note");
    await context.setOffline(false);
  } finally {
    stall.resolve();
    await context.close();
    await server.close();
    cleanupAll();
  }
});
