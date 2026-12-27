import { cpSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, BrowserContext, CDPSession, Page } from "@playwright/test";
import { renderServiceWorker, stampShellHtml, writeShellAsset } from "../../apps/web/pwa";

export interface BenchServerHandle {
  origin: string;
  setSwOverride: (next: string | null) => void;
  setActiveDir: (dir: string) => void;
  resetCounters: () => void;
  counters: () => { requestCount: number; transferBytes: number };
}

interface LaunchSample {
  workerStart: number;
  responseStart: number;
  domInteractive: number;
  fcp: number;
  lcp: number;
  longTaskCount: number;
  longTaskTotalMs: number;
  longTaskMaxMs: number;
  lockScreenMs: number;
  unlockToEditorMs: number | null;
  jsHeapBytes: number | null;
  netReqs: number;
  transferBytes: number;
}

interface SampleOptions {
  reload?: boolean;
  stopWorker?: boolean;
  measureUnlock?: boolean;
}

interface BenchSession {
  page: Page;
  context: BrowserContext;
  cdp: CDPSession;
  server: BenchServerHandle;
}

function p(values: number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].toSorted((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((q / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeSamples(scenario: string, strategy: string, samples: LaunchSample[]) {
  const num = (fn: (s: LaunchSample) => number) => {
    const vals = samples.map(fn);
    return { p50: p(vals, 50), p95: p(vals, 95) };
  };
  const unlockVals = samples.flatMap((s) => (s.unlockToEditorMs === null ? [] : [s.unlockToEditorMs]));
  const heapVals = samples.flatMap((s) => (s.jsHeapBytes === null ? [] : [s.jsHeapBytes]));
  return {
    scenario,
    strategy,
    trials: samples.length,
    workerStart: num((s) => s.workerStart),
    responseStart: num((s) => s.responseStart),
    domInteractive: num((s) => s.domInteractive),
    fcp: num((s) => s.fcp),
    lcp: num((s) => s.lcp),
    longTaskCount: num((s) => s.longTaskCount),
    longTaskMaxMs: num((s) => s.longTaskMaxMs),
    lockScreenMs: num((s) => s.lockScreenMs),
    unlockToEditorMs: unlockVals.length ? { p50: p(unlockVals, 50), p95: p(unlockVals, 95) } : null,
    jsHeapMiB: heapVals.length ? p(heapVals.map((v) => v / (1024 * 1024)), 50) : null,
    netReqs: p(samples.map((s) => s.netReqs), 50),
    transferBytes: p(samples.map((s) => s.transferBytes), 50),
  };
}

function buildNavPreloadSw(baseSwSource: string): string {
  const activateBlock = `self.addEventListener('activate', event => event.waitUntil((async () => {
  const preload = self.registration && self.registration.navigationPreload;
  if (preload && typeof preload.enable === 'function') {
    await preload.enable().catch(() => {});
  }
  await self.clients.claim();
  await pruneUnusedCaches();
})()));`;
  const navBlock = `async function handleNavigateFetch(request, preloadResponse) {
  try {
    const cache = await openActiveCache();
    const cached = await cache.match('/', { ignoreVary: true });
    if (preloadResponse) {
      try {
        const preloaded = await preloadResponse;
        if (isValidBasicResponse(preloaded) && isValidContentType('/', preloaded.headers.get('content-type'))) {
          return preloaded;
        }
      } catch {
        // Fall through to network or cached fallback.
      }
    }
    try {
      const res = await fetch(request);
      if (isValidBasicResponse(res) && isValidContentType('/', res.headers.get('content-type'))) return res;
      return cached ?? Response.error();
    } catch {
      return cached ?? Response.error();
    }
  } catch {
    resetActiveCache();
    return Response.error();
  }
}`;
  return baseSwSource
    .replace(/self\.addEventListener\('activate'[\s\S]*?\)\)\);/u, activateBlock)
    .replace(/async function handleNavigateFetch\(request, preloadResponse\) \{[\s\S]*?\n\}/u, navBlock);
}

function createUpdatedSyntheticDir(baseDir: string): string {
  const dir = mkdtempSync(join(tmpdir(), "veylo-launch-upd-"));
  cpSync(baseDir, dir, { recursive: true });
  const indexPath = join(dir, "index.html");
  const html = readFileSync(indexPath, "utf8");
  const match = html.match(/\/assets\/(styles-[A-Za-z0-9_-]+\.css)/u);
  if (!match?.[1]) throw new Error("Missing styles css in index.html");
  const nextStyles = "styles-benchupd.css";
  renameSync(join(dir, "assets", match[1]), join(dir, "assets", nextStyles));
  writeFileSync(
    join(dir, "assets", nextStyles),
    `${readFileSync(join(dir, "assets", nextStyles), "utf8")}\nhtml{--veylo-bench:updated;}\n`,
  );
  const stamped = stampShellHtml(dir, html.replaceAll(`/assets/${match[1]}`, `/assets/${nextStyles}`));
  writeFileSync(indexPath, stamped.html);
  writeShellAsset(dir, stamped.html, stamped.generation);
  writeFileSync(join(dir, "sw.js"), renderServiceWorker(dir, stamped.html));
  return dir;
}

async function attachObservers(page: Page) {
  await page.addInitScript(() => {
    const store = { lcp: 0, ltCount: 0, ltTotal: 0, ltMax: 0 };
    Reflect.set(window, "__veyloBench", store);
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) store.lcp = Math.max(store.lcp, entry.startTime);
      }).observe({ type: "largest-contentful-paint", buffered: true });
    } catch {
      // Optional observer.
    }
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          store.ltCount++;
          store.ltTotal += entry.duration;
          store.ltMax = Math.max(store.ltMax, entry.duration);
        }
      }).observe({ type: "longtask", buffered: true });
    } catch {
      // Optional observer.
    }
  });
}

async function readPageMetrics(page: Page) {
  return page.evaluate(() => {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    const fcpEntry = performance.getEntriesByName("first-contentful-paint")[0];
    const store = Reflect.get(window, "__veyloBench") as
      | { lcp: number; ltCount: number; ltTotal: number; ltMax: number }
      | undefined;
    const mem = Reflect.get(performance, "memory") as { usedJSHeapSize?: number } | undefined;
    return {
      workerStart: nav ? nav.workerStart : 0,
      responseStart: nav ? nav.responseStart : 0,
      domInteractive: nav ? nav.domInteractive : 0,
      fcp: fcpEntry ? fcpEntry.startTime : 0,
      lcp: store?.lcp ?? 0,
      longTaskCount: store?.ltCount ?? 0,
      longTaskTotalMs: store?.ltTotal ?? 0,
      longTaskMaxMs: store?.ltMax ?? 0,
      jsHeapBytes: typeof mem?.usedJSHeapSize === "number" ? mem.usedJSHeapSize : null,
    };
  });
}

async function setupLocalVaultLocked(session: BenchSession) {
  await session.cdp.send("WebAuthn.enable");
  await session.cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      hasPrf: true,
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  await session.page.getByRole("button", { name: "新しく始める", exact: true }).click();
  await session.page.getByRole("button", { name: "この端末だけで使う", exact: true }).click();
  await session.page.getByRole("button", { name: "保管したのでパスキーを設定", exact: true }).click();
  await session.page.locator(".bn-editor").waitFor({ state: "visible" });
  await session.page.getByRole("button", { name: "ロック", exact: true }).click();
  await session.page
    .getByRole("heading", { name: "保管庫のロックを解除", exact: true })
    .waitFor({ state: "visible" });
}

async function measureUnlock(page: Page): Promise<number> {
  const unlockStart = performance.now();
  await page.getByRole("button", { name: "パスキーで開く", exact: true }).click();
  await page.locator(".bn-editor").waitFor({ state: "visible" });
  const elapsed = Number((performance.now() - unlockStart).toFixed(2));
  await page.getByRole("button", { name: "ロック", exact: true }).click();
  await page
    .getByRole("heading", { name: "保管庫のロックを解除", exact: true })
    .waitFor({ state: "visible" });
  return elapsed;
}

async function runSample(session: BenchSession, options: SampleOptions): Promise<LaunchSample> {
  if (options.stopWorker) {
    await session.cdp.send("ServiceWorker.enable");
    await session.cdp.send("ServiceWorker.stopAllWorkers");
  }
  session.server.resetCounters();
  const start = performance.now();
  if (options.reload) await session.page.reload({ waitUntil: "load" });
  else await session.page.goto(session.server.origin, { waitUntil: "load" });
  await session.page
    .getByRole("heading", { name: "保管庫のロックを解除", exact: true })
    .or(session.page.getByRole("button", { name: "新しく始める", exact: true }))
    .waitFor({ state: "visible" });
  const lockScreenMs = Number((performance.now() - start).toFixed(2));
  const counts = session.server.counters();
  const metrics = await readPageMetrics(session.page);
  const unlockToEditorMs = options.measureUnlock ? await measureUnlock(session.page) : null;
  return {
    ...metrics,
    lockScreenMs,
    unlockToEditorMs,
    netReqs: counts.requestCount,
    transferBytes: counts.transferBytes,
  };
}

async function collectSeries(session: BenchSession, trials: number, options: SampleOptions) {
  const samples: LaunchSample[] = [];
  for (let i = 0; i < trials; i++) samples.push(await runSample(session, options));
  return samples;
}

async function benchSwOnlyScenarios(session: BenchSession, strategy: string, trials: number) {
  const cold = await collectSeries(session, trials, { reload: true, stopWorker: true });
  await session.context.setOffline(true);
  const offline = await collectSeries(session, trials, { reload: true });
  await session.context.setOffline(false);
  await session.cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "display-mode", value: "standalone" }],
  });
  const standalone = await collectSeries(session, trials, { reload: true, measureUnlock: true });
  await session.cdp.send("Emulation.setEmulatedMedia", { features: [] });
  return [
    summarizeSamples("cold-sw-launch", strategy, cold),
    summarizeSamples("offline-reload", strategy, offline),
    summarizeSamples("standalone-resume", strategy, standalone),
  ];
}

async function benchThrottled(session: BenchSession, strategy: string, trials: number) {
  await session.cdp.send("Network.enable");
  await session.cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 150,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  });
  await session.cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  const throttled = await collectSeries(session, trials, { reload: true });
  await session.cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
  await session.cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  });
  return summarizeSamples("throttled-4x-cpu", strategy, throttled);
}

async function benchPostUpdate(session: BenchSession, clientDir: string) {
  const updDir = createUpdatedSyntheticDir(clientDir);
  try {
    session.server.setActiveDir(updDir);
    await session.page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg?.update();
    });
    const updateBtn = session.page
      .getByTestId("app-update-banner")
      .getByRole("button", { name: "更新する", exact: true });
    await updateBtn.waitFor({ state: "visible" });
    session.server.resetCounters();
    const t0 = performance.now();
    await updateBtn.click();
    await session.page
      .getByRole("heading", { name: "保管庫のロックを解除", exact: true })
      .waitFor({ state: "visible" });
    const lockScreenMs = Number((performance.now() - t0).toFixed(2));
    const metrics = await readPageMetrics(session.page);
    const counts = session.server.counters();
    return summarizeSamples("post-update-reload", "cache-first", [
      { ...metrics, lockScreenMs, unlockToEditorMs: null, netReqs: counts.requestCount, transferBytes: counts.transferBytes },
    ]);
  } finally {
    session.server.setActiveDir(clientDir);
    rmSync(updDir, { recursive: true, force: true });
  }
}

async function benchLaunchStrategy(
  browser: Browser,
  server: BenchServerHandle,
  clientDir: string,
  strategy: "no-sw" | "cache-first" | "network-first-nav-preload",
  trials: number,
) {
  const context = await browser.newContext({
    serviceWorkers: strategy === "no-sw" ? "block" : "allow",
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const session: BenchSession = { page, context, cdp, server };
  await attachObservers(page);
  try {
    server.setActiveDir(clientDir);
    const first = summarizeSamples("first-visit", strategy, [await runSample(session, {})]);
    await setupLocalVaultLocked(session);
    if (strategy !== "no-sw") {
      await page.evaluate(async () => {
        await navigator.serviceWorker.ready;
      });
    }
    const warm = summarizeSamples(
      "warm-launch",
      strategy,
      await collectSeries(session, trials, { reload: true, measureUnlock: true }),
    );
    const results = [first, warm];
    if (strategy !== "no-sw") results.push(...(await benchSwOnlyScenarios(session, strategy, trials)));
    results.push(await benchThrottled(session, strategy, trials));
    if (strategy === "cache-first") results.push(await benchPostUpdate(session, clientDir));
    return results;
  } finally {
    await cdp.detach().catch(() => {});
    await context.close();
  }
}

export async function runLaunchBenchmark(
  browser: Browser,
  server: BenchServerHandle,
  clientDir: string,
  baseSw: string,
  trials: number,
) {
  server.setSwOverride(null);
  const noSw = await benchLaunchStrategy(browser, server, clientDir, "no-sw", trials);
  const cacheFirst = await benchLaunchStrategy(browser, server, clientDir, "cache-first", trials);
  server.setSwOverride(buildNavPreloadSw(baseSw));
  const navPreload = await benchLaunchStrategy(browser, server, clientDir, "network-first-nav-preload", trials);
  server.setSwOverride(null);
  return { mode: "launch", trials, results: [...noSw, ...cacheFirst, ...navPreload] };
}
