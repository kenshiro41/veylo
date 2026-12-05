import { type Browser, type Page, chromium, expect } from "@playwright/test";
import * as v from "valibot";
import {
  pageSocketMessageSchema,
  pullSchema,
  requireValue,
  streamPageSchema,
} from "../../packages/shared/src/index";
import {
  authorizeBrowser,
  clientMetrics,
  edit,
  menu,
  openBrowser,
  openMemo,
  synced,
  unlock,
} from "./browser";
import {
  buildReport,
  firstErrorLine,
  type FailureSummary,
  type HttpSample,
  type Result,
} from "./report";
import { buildWorker, createRuntime, type Metric, origin, seed } from "./runtime";

const options = v.object({
  items: v.optional(v.picklist([10, 100, 1000, 10000]), 1000),
  history: v.optional(v.picklist([1, 100, 1000]), 1),
  devices: v.optional(v.picklist([1, 3, 10]), 3),
  latency: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0)), 0),
  idleMs: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1)), 31_000),
  samples: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1)), 3),
  mode: v.optional(v.picklist(["timing", "profile"]), "timing"),
  legacySocket: v.boolean(),
  longIdle: v.boolean(),
});

function numberFromEnv(value: string | undefined) {
  return value === undefined ? undefined : Number(value);
}

const config = v.parse(options, {
  items: numberFromEnv(process.env.PERF_ITEMS),
  history: numberFromEnv(process.env.PERF_HISTORY),
  devices: numberFromEnv(process.env.PERF_DEVICES),
  latency: numberFromEnv(process.env.PERF_LATENCY_MS),
  idleMs: numberFromEnv(process.env.PERF_IDLE_MS),
  samples: numberFromEnv(process.env.PERF_SAMPLES),
  mode: process.env.PERF_MODE,
  legacySocket: process.env.PERF_PAGE_WS === "1",
  longIdle: process.env.PERF_LONG_IDLE === "1",
});

const syncTimeout = config.items >= 10_000 ? 300_000 : 120_000;

class OperationError extends Error {
  constructor(
    readonly operation: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

const measuredRoutes = new Set([
  "GET /api/me",
  "GET /api/keys",
  "GET /api/workspaces",
  "GET /api/sync",
  "POST /api/sync",
  "GET /api/turnstile/status",
]);
function measuredRoute(method: string, url: URL) {
  const route = `${method} ${url.pathname}`;
  return measuredRoutes.has(route) ? route : "other";
}
function socketPath(fixture: Setup) {
  return config.legacySocket ? `/api/pages/${fixture.hotPageId}/socket` : "/api/sync/socket";
}

function observeHttp(page: Page, http: Promise<HttpSample>[], pulledCursors: Set<number>) {
  page.on("websocket", (socket) => {
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload !== "string") return;
      const parsed = v.safeParse(pageSocketMessageSchema, JSON.parse(payload));
      if (!parsed.success || parsed.output.type !== "history") return;
      for (const event of parsed.output.history.events) pulledCursors.add(event.cursor);
    });
  });
  page.on("requestfinished", (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || !url.pathname.startsWith("/api/")) return;
    http.push(
      (async () => {
        const response = requireValue(await request.response());
        const { responseEnd } = request.timing();
        const sample: HttpSample = {
          status: response.status(),
          ms: responseEnd,
          route: measuredRoute(request.method(), url),
        };
        if (config.mode === "profile") {
          const sizes = await request.sizes();
          sample.bytes = sizes.requestBodySize + sizes.responseBodySize;
        }
        if (request.method() === "GET" && url.pathname === "/api/sync" && response.ok()) {
          const schema = url.searchParams.has("stream") ? streamPageSchema : pullSchema;
          const pulled = v.parse(schema, await response.json());
          sample.events = pulled.events.length;
          for (const event of pulled.events) pulledCursors.add(event.cursor);
        }
        return sample;
      })(),
    );
  });
  page.on("requestfailed", (request) => {
    if (request.url().startsWith(`${origin}/api/`))
      http.push(
        Promise.resolve({
          status: 0,
          ms: request.timing().responseEnd,
          route: measuredRoute(request.method(), new URL(request.url())),
        }),
      );
  });
}

function createMeasure(
  metrics: Metric[],
  http: Promise<HttpSample>[],
  pulledCursors: Set<number>,
) {
  return async (operation: string, pages: Page[], action: () => Promise<unknown>) => {
    metrics.length = 0;
    http.length = 0;
    pulledCursors.clear();
    const start = Date.now();
    const clock = performance.now();
    try {
      await action();
    } catch (error) {
      console.error(`PERF operation failed: ${operation}`);
      throw error instanceof OperationError ? error : new OperationError(operation, error);
    }
    const ms = performance.now() - clock;
    const end = Date.now();
    // Tail delivery is asynchronous and excluded from operation latency.
    await Bun.sleep(120);
    const client = (await Promise.all(pages.map((page) => clientMetrics(page, start, end)))).flat();
    const requests = await Promise.all(http);
    return { operation, ms, client, http: requests, worker: metrics.slice() };
  };
}

type Setup = Awaited<ReturnType<typeof seed>>;
type Runtime = Awaited<ReturnType<typeof createRuntime>>;
type Measure = ReturnType<typeof createMeasure>;
const initial = (page: Page) =>
  page.getByRole("heading", { name: "Veylo を使い始める", exact: true }).waitFor();

async function loadDevice(page: Page, fixture: Setup, index: number) {
  await authorizeBrowser(
    page,
    fixture.bundle,
    requireValue(fixture.tokens[index]),
    fixture.clearance,
  );
}

async function afterPull(
  page: Page,
  pulledCursors: Set<number>,
  action: () => Promise<unknown>,
) {
  const before = pulledCursors.size;
  await action();
  await expect
    .poll(() => pulledCursors.size, { timeout: 120_000, intervals: [25, 50, 100] })
    .toBeGreaterThan(before);
  await synced(page, syncTimeout);
}

async function afterSave(page: Page, fixture: Setup, action: () => Promise<unknown>) {
  const before = await fixture.hotVersion();
  await action();
  await expect
    .poll(fixture.hotVersion, { timeout: 30000, intervals: [25, 50, 100] })
    .toBeGreaterThan(before);
  await synced(page, syncTimeout);
}

function assertPulled(operation: string, pulledCount: number, expected: number) {
  if (pulledCount !== expected)
    throw new OperationError(
      operation,
      new Error(`PERF unexpected sync event count for ${operation}: ${pulledCount}`),
    );
}

async function loadAndEdit(
  page: Page,
  fixture: Setup,
  measure: Measure,
  pulledCursors: Set<number>,
  results: Result[],
) {
  results.push(
    await measure("firstStartup", [page], async () => {
      await page.goto(origin);
      await initial(page);
    }),
  );
  await loadDevice(page, fixture, 0);
  // Delay automatic sync while still letting the browser import the editor modules.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
  });
  results.push(await measure("unlock", [page], () => unlock(page, fixture.recoveryKey)));
  const initialSync = await measure("initialSync", [page], async () => {
    await page.evaluate(() => {
      Reflect.deleteProperty(navigator, "onLine");
      window.dispatchEvent(new Event("online"));
    });
    await synced(page, syncTimeout);
    await expect(menu(page).getByText("Performance note", { exact: true })).toBeVisible();
  });
  assertPulled("initialSync", pulledCursors.size, config.items + config.history - 1);
  results.push(initialSync);
  await fixture.insert(100, "delta");
  await page.getByTestId("sync-status-button").click();
  const syncAction = page
    .getByRole("dialog", { name: "同期ステータス" })
    .getByRole("button", { name: "今すぐ同期", exact: true });
  await expect(syncAction).toBeVisible();
  const delta = await measure("deltaSync100", [page], () =>
    afterPull(page, pulledCursors, () => syncAction.click()),
  );
  assertPulled("deltaSync100", pulledCursors.size, 100);
  results.push(delta);
  const sidebarHeader = page.getByTestId("sidebar-header");
  const searchToggle = sidebarHeader.getByRole("button", { name: "検索", exact: true });
  await searchToggle.click();
  const search = sidebarHeader.getByLabel("ページを検索", { exact: true });
  await expect(search).toBeVisible();
  results.push(
    await measure("memoList", [page], async () => {
      await search.fill("Performance note 2");
      await expect(menu(page).getByText("Performance note", { exact: true })).toHaveCount(0);
      await search.fill("");
      await expect(menu(page).getByText("Performance note", { exact: true })).toBeVisible();
    }),
  );
  await searchToggle.click();
  await menu(page).getByText("Performance note 2", { exact: true }).click();
  await expect(page.locator("main").getByLabel("ページタイトル")).toHaveValue(
    "Performance note 2",
  );
  results.push(await measure("openMemo", [page], () => openMemo(page)));
  await synced(page, syncTimeout);
  const title = page.locator("main").getByLabel("ページタイトル");
  const save = await measure("saveMemo", [page], () =>
    afterSave(page, fixture, () => title.fill("Performance note saved")),
  );
  const savedBytes = await fixture.updateBytes();
  if (savedBytes === 0) throw new Error("PERF autosave did not persist a Yjs snapshot");
  results.push({ ...save, yjsBytes: savedBytes });
  const typing = await measure("continuousTyping", [page], () =>
    afterSave(page, fixture, () => edit(page, "edit ".repeat(20), 8)),
  );
  results.push({ ...typing, yjsBytes: await fixture.updateBytes() });
}

async function connectPeers(runtime: Runtime, fixture: Setup) {
  const peers: NonNullable<Awaited<ReturnType<Runtime["dispatchFetch"]>>["webSocket"]>[] = [];
  for (const token of fixture.tokens.slice(1)) {
    const response = await runtime.dispatchFetch(`${origin}${socketPath(fixture)}`, {
      headers: {
        Upgrade: "websocket",
        Origin: origin,
        Cookie: `veylo_session=${token}; veylo_human=${fixture.clearance}`,
      },
    });
    if (response.status !== 101)
      throw new Error(`PERF peer connection failed (${response.status})`);
    const socket = requireValue(response.webSocket);
    socket.accept();
    peers.push(socket);
  }
  return peers;
}

async function reconnectSocket(page: Page, fixture: Setup, runtime: Runtime) {
  const connected = page.waitForEvent("websocket", {
    predicate: (socket) => new URL(socket.url()).pathname === socketPath(fixture),
  });
  await runtime.unsafeEvictDurableObject("performance", "PageRoom", {
    name: config.legacySocket
      ? `${fixture.bundle.id}:${fixture.hotPageId}`
      : `personal:${fixture.bundle.id}`,
    webSockets: "close",
  });
  await fixture.insert(1, "reconnect");
  await connected;
  await expect(menu(page).getByText("Reconnected note", { exact: true })).toBeVisible({
    timeout: 45000,
  });
}

async function realtime(
  page: Page,
  fixture: Setup,
  runtime: Runtime,
  measure: Measure,
  results: Result[],
) {
  const peers = await connectPeers(runtime, fixture);
  try {
    results.push(await measure("idle", [page], () => Bun.sleep(config.idleMs)));
    results.push(
      await measure("fanoutSave", [page], async () => {
        const delivered = peers.map(
          (peer) =>
            new Promise<void>((resolve, reject) => {
              const timeout = setTimeout(() => reject(new Error("PERF delivery timeout")), 20_000);
              peer.addEventListener(
                "message",
                () => {
                  clearTimeout(timeout);
                  resolve();
                },
                { once: true },
              );
            }),
        );
        await Promise.all([
          ...delivered,
          afterSave(page, fixture, () => edit(page, "fanout memo")),
        ]);
      }),
    );
    results.push(
      await measure("websocketReconnect", [page], () => reconnectSocket(page, fixture, runtime)),
    );
    results.push(
      await measure("offlineRecovery", [page], async () => {
        await page.context().setOffline(true);
        await edit(page, "offline memo");
        await expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("オフライン");
        await afterSave(page, fixture, () => page.context().setOffline(false));
        await expect(page.locator(".bn-editor")).toContainText("offline memo");
      }),
    );
  } finally {
    for (const peer of peers) peer.close(1000);
  }
}

async function collaboration(
  page: Page,
  peer: Page,
  fixture: Setup,
  measure: Measure,
  pulledCursors: Set<number>,
) {
  await peer.goto(origin);
  await initial(peer);
  await loadDevice(peer, fixture, 1);
  await unlock(peer, fixture.recoveryKey);
  await synced(peer, syncTimeout);
  await menu(peer).getByText("Performance note saved", { exact: true }).click();
  await peer.locator(".bn-editor").waitFor();
  const left = "collaboration-left";
  const right = "collaboration-right";
  return measure("concurrentEdit", [page, peer], async () => {
    await Promise.all(
      config.legacySocket
        ? [
            afterPull(page, pulledCursors, () => edit(page, left)),
            afterPull(peer, pulledCursors, () => edit(peer, right)),
          ]
        : [edit(page, left), edit(peer, right)],
    );
    for (const browser of [page, peer]) {
      const editor = browser.locator(".bn-editor");
      await expect(editor).toContainText(left, { timeout: 75000 });
      await expect(editor).toContainText(right, { timeout: 75000 });
    }
  });
}

async function secondTab(
  page: Page,
  recoveryKey: string,
  http: Promise<HttpSample>[],
  pulledCursors: Set<number>,
  measure: Measure,
) {
  const tab = await page.context().newPage();
  observeHttp(tab, http, pulledCursors);
  try {
    return await measure("secondTab", [page, tab], async () => {
      await tab.goto(origin);
      await expect(tab.getByRole("heading", { name: "保管庫のロックを解除", exact: true })).toBeVisible();
      await tab.getByText("別の方法を使用", { exact: true }).click();
      await tab.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
      await tab.getByLabel("復旧キー", { exact: true }).fill(recoveryKey);
      await tab.getByRole("button", { name: "保管庫を解除", exact: true }).click();
      await expect(tab.getByRole("alert")).toContainText("別のタブ");
      await expect(menu(page)).toBeVisible();
    });
  } finally {
    await tab.close();
  }
}

async function longIdle(page: Page, measure: Measure) {
  await page.bringToFront();
  await page.locator("body").press("Shift");
  const first = await measure("idle30Minutes", [page], async () => {
    for (let step = 0; step < 12; step++) {
      await page.clock.fastForward(25000);
      await Bun.sleep(200);
    }
    await expect(page.getByRole("heading", { name: "保管庫のロックを解除", exact: true })).toBeVisible();
    await page.clock.fastForward(25 * 60000);
  });
  const second = await measure("idleNext30Minutes", [page], () =>
    page.clock.fastForward(30 * 60000),
  );
  return [first, second];
}

async function run(browser: Browser, worker: string, results: Result[]) {
  const workerMetrics: Metric[] = [];
  const http: Promise<HttpSample>[] = [];
  const pulledCursors = new Set<number>();
  const details = config.mode === "profile";
  const runtime = await createRuntime(worker, details, workerMetrics);
  const pages: Page[] = [];
  try {
    const db = await runtime.getD1Database("DB", "performance");
    const fixture = await seed(db, config.devices);
    await fixture.insert(config.items, "initial");
    await fixture.insert(config.history - 1, "history");
    const page = await openBrowser(browser, details, config.latency);
    pages.push(page);
    if (config.longIdle) await page.clock.install();
    observeHttp(page, http, pulledCursors);
    const measure = createMeasure(workerMetrics, http, pulledCursors);
    await loadAndEdit(page, fixture, measure, pulledCursors, results);
    await realtime(page, fixture, runtime, measure, results);
    if (config.devices > 1) {
      const peer = await openBrowser(browser, details, config.latency);
      pages.push(peer);
      observeHttp(peer, http, pulledCursors);
      results.push(await collaboration(page, peer, fixture, measure, pulledCursors));
    }
    results.push(await secondTab(page, fixture.recoveryKey, http, pulledCursors, measure));
    if (config.longIdle) results.push(...(await longIdle(page, measure)));
  } finally {
    await Promise.all(pages.map((page) => page.context().close()));
    await runtime.dispose();
  }
}

const main = async () => {
  const worker = await buildWorker();
  const browser = await chromium.launch({
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"],
  });
  try {
    const runs: Result[][] = [];
    let failure: FailureSummary | undefined;
    for (let index = 0; index < config.samples; index++) {
      console.error(`PERF-01 ${config.mode} ${index + 1}/${config.samples}`);
      const results: Result[] = [];
      runs.push(results);
      try {
        await run(browser, worker, results);
      } catch (error) {
        const operation = error instanceof OperationError ? error.operation : undefined;
        failure = {
          sample: index + 1,
          ...(operation ? { operation } : {}),
          message: firstErrorLine(error),
        };
        console.error(
          "PERF-01 failed. Check the last completed operation and the local test prerequisites.",
          error instanceof Error ? error.message : String(error),
        );
        process.exitCode = 1;
        break;
      }
    }
    console.log(
      JSON.stringify(
        buildReport({
          config,
          environment: {
            revision: Bun.spawnSync(["git", "rev-parse", "HEAD"], { stderr: "ignore" })
              .stdout.toString()
              .trim(),
            platform: process.platform,
            arch: process.arch,
            bun: Bun.version,
            chromium: browser.version(),
          },
          runs,
          details: config.mode === "profile",
          failure,
        }),
        null,
        2,
      ),
    );
  } finally {
    await browser.close();
  }
};

await main().catch((error: unknown) => {
  console.error(
    "PERF-01 failed. Check the last completed operation and the local test prerequisites.",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
});
