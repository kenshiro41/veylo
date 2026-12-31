import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { runLaunchBenchmark } from "./pwa-launch-scenarios";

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

interface CacheStrategyMetrics {
  strategy: "no-sw" | "cache-first" | "http-probe-first";
  trials: number;
  install: {
    requests: number;
    transferBytes: number;
    durationMs: number;
    cacheEntries: number;
    cacheBytes: number;
  } | null;
  warmHttpHit: { domInteractiveP50: number; domInteractiveP95: number; fcpP50: number; fcpP95: number; netReqs: number };
  warmSwHttpMiss: { domInteractiveP50: number; domInteractiveP95: number; fcpP50: number; fcpP95: number; netReqs: number } | null;
  coldSw: { domInteractiveP50: number; domInteractiveP95: number; fcpP50: number; fcpP95: number } | null;
  offlineOk: boolean;
}

interface ReloadSample {
  domInteractive: number;
  fcp: number;
  netReqs: number;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(samples: ReloadSample[]) {
  return {
    domInteractiveP50: percentile(samples.map((s) => s.domInteractive), 50),
    domInteractiveP95: percentile(samples.map((s) => s.domInteractive), 95),
    fcpP50: percentile(samples.map((s) => s.fcp), 50),
    fcpP95: percentile(samples.map((s) => s.fcp), 95),
    netReqs: samples.at(-1)?.netReqs ?? 0,
  };
}

function buildHttpProbeSw(baseSwSource: string): string {
  const probeFn = `
async function handleKnownAssetFetch(pathname, request) {
  if (pathname.startsWith('/assets/') && request) {
    try {
      const probe = await fetch(new Request(request.url, {
        mode: 'same-origin',
        cache: 'only-if-cached',
        credentials: request.credentials,
        integrity: request.integrity,
      }));
      if (isValidBasicResponse(probe) && isValidContentType(pathname, probe.headers.get('content-type'))) {
        return probe;
      }
    } catch {
      // Cache miss, 504, or unsupported mode falls through to Cache Storage.
    }
  }
  try {
    const cache = await openActiveCache();
    const cached = await cache.match(pathname, { ignoreVary: true });
    if (cached) return cached;
    const entry = await fetchValidatedAsset(pathname);
    await cache.put(pathname, createResponse(entry.bytes, entry.headers));
    return createResponse(entry.bytes, entry.headers);
  } catch {
    resetActiveCache();
    return Response.error();
  }
}
`;
  return baseSwSource
    .replace(/async function handleKnownAssetFetch\(pathname\) \{[\s\S]*?\n\}/u, probeFn.trim())
    .replace(
      "event.respondWith(handleKnownAssetFetch(url.pathname));",
      "event.respondWith(handleKnownAssetFetch(url.pathname, event.request));",
    );
}

async function startBenchServer(clientDir: string) {
  let activeDir = clientDir;
  let swOverride: string | null = null;
  let requestCount = 0;
  let transferBytes = 0;
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/sw.js" && swOverride !== null) {
      const body = Buffer.from(swOverride, "utf8");
      requestCount++;
      transferBytes += body.byteLength;
      res.writeHead(200, { "cache-control": "no-cache", "content-type": CONTENT_TYPES[".js"] });
      res.end(body);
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
    const body = readFileSync(filePath);
    requestCount++;
    transferBytes += body.byteLength;
    res.writeHead(200, {
      "cache-control": isImmutable ? "public, max-age=31536000, immutable" : "no-cache",
      "content-type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
    });
    res.end(body);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    origin: `http://localhost:${address.port}`,
    setActiveDir(next: string) {
      activeDir = next;
    },
    setSwOverride(next: string | null) {
      swOverride = next;
    },
    resetCounters() {
      requestCount = 0;
      transferBytes = 0;
    },
    counters: () => ({ requestCount, transferBytes }),
    close: () =>
      new Promise<void>((done, fail) => server.close((err) => (err ? fail(err) : done()))),
  };
}

async function waitControllerReady(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((done) =>
        navigator.serviceWorker.addEventListener("controllerchange", () => done(), { once: true }),
      );
    }
  });
}

async function readCacheSize(page: Page) {
  return page.evaluate(async () => {
    let entries = 0;
    let bytes = 0;
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const req of await cache.keys()) {
        entries++;
        const res = await cache.match(req, { ignoreVary: true });
        if (res) bytes += (await res.arrayBuffer()).byteLength;
      }
    }
    return { entries, bytes };
  });
}

async function measureReload(page: Page, server: Awaited<ReturnType<typeof startBenchServer>>) {
  server.resetCounters();
  await page.reload({ waitUntil: "load" });
  await page.getByRole("button", { name: "新しく始める", exact: true }).waitFor({ state: "visible" });
  const timing = await page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const fcpEntry = performance.getEntriesByName("first-contentful-paint")[0];
    return {
      domInteractive: nav ? nav.domInteractive : 0,
      fcp: fcpEntry ? fcpEntry.startTime : 0,
    };
  });
  return { ...timing, netReqs: server.counters().requestCount };
}

async function stopActiveWorker(context: BrowserContext, page: Page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send("ServiceWorker.enable");
  const versionId = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.getRegistration();
    return Boolean(reg?.active);
  });
  if (versionId) await cdp.send("ServiceWorker.stopAllWorkers");
  await cdp.detach();
}

async function benchStrategy(
  browser: Browser,
  server: Awaited<ReturnType<typeof startBenchServer>>,
  strategy: CacheStrategyMetrics["strategy"],
  trials: number,
): Promise<CacheStrategyMetrics> {
  const context = await browser.newContext({
    serviceWorkers: strategy === "no-sw" ? "block" : "allow",
  });
  const page = await context.newPage();
  try {
    server.resetCounters();
    const t0 = performance.now();
    await page.goto(server.origin, { waitUntil: "load" });
    await page.getByRole("button", { name: "新しく始める", exact: true }).waitFor({ state: "visible" });
    let install: CacheStrategyMetrics["install"] = null;
    if (strategy !== "no-sw") {
      await waitControllerReady(page);
      const durationMs = Number((performance.now() - t0).toFixed(2));
      const cache = await readCacheSize(page);
      const counts = server.counters();
      install = {
        requests: counts.requestCount,
        transferBytes: counts.transferBytes,
        durationMs,
        cacheEntries: cache.entries,
        cacheBytes: cache.bytes,
      };
    }

    const warmHitSamples: ReloadSample[] = [];
    for (let i = 0; i < trials; i++) warmHitSamples.push(await measureReload(page, server));

    let warmSwHttpMiss: CacheStrategyMetrics["warmSwHttpMiss"] = null;
    let coldSw: CacheStrategyMetrics["coldSw"] = null;
    let offlineOk = false;

    if (strategy !== "no-sw") {
      const cdp = await context.newCDPSession(page);
      const missSamples: ReloadSample[] = [];
      for (let i = 0; i < trials; i++) {
        await cdp.send("Network.clearBrowserCache");
        missSamples.push(await measureReload(page, server));
      }
      warmSwHttpMiss = summarize(missSamples);
      await cdp.detach();

      const coldSamples: ReloadSample[] = [];
      for (let i = 0; i < trials; i++) {
        await stopActiveWorker(context, page);
        coldSamples.push(await measureReload(page, server));
      }
      const coldSummary = summarize(coldSamples);
      coldSw = {
        domInteractiveP50: coldSummary.domInteractiveP50,
        domInteractiveP95: coldSummary.domInteractiveP95,
        fcpP50: coldSummary.fcpP50,
        fcpP95: coldSummary.fcpP95,
      };

      await context.setOffline(true);
      await page.reload({ waitUntil: "load" });
      await page.getByRole("button", { name: "新しく始める", exact: true }).waitFor({ state: "visible" });
      offlineOk = true;
      await context.setOffline(false);
    }

    return {
      strategy,
      trials,
      install,
      warmHttpHit: summarize(warmHitSamples),
      warmSwHttpMiss,
      coldSw,
      offlineOk,
    };
  } finally {
    await context.close();
  }
}

async function main() {
  const modeArg = process.argv.find((arg) => arg.startsWith("--mode="));
  const mode = modeArg ? modeArg.split("=")[1] : "cache";
  const trialsArg = process.argv.find((arg) => arg.startsWith("--trials="));
  const trials = trialsArg ? Number(trialsArg.split("=")[1]) : 7;
  const clientDir = resolve("apps/web/.cloudflare/output/v1/workers/default/assets");
  const baseSw = readFileSync(join(clientDir, "sw.js"), "utf8");
  const server = await startBenchServer(clientDir);
  const browser = await chromium.launch();
  try {
    if (mode === "launch") {
      console.log(
        JSON.stringify(await runLaunchBenchmark(browser, server, clientDir, baseSw, trials), null, 2),
      );
      return;
    }
    const results: CacheStrategyMetrics[] = [];
    server.setSwOverride(null);
    results.push(await benchStrategy(browser, server, "no-sw", trials));
    results.push(await benchStrategy(browser, server, "cache-first", trials));
    server.setSwOverride(buildHttpProbeSw(baseSw));
    results.push(await benchStrategy(browser, server, "http-probe-first", trials));
    console.log(JSON.stringify({ mode: "cache", trials, results }, null, 2));
  } finally {
    await browser.close();
    await server.close();
  }
}

await main();
