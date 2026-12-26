import { chromium, expect, type Page } from "@playwright/test";
import { requireValue } from "../../packages/shared/src/index";
import { authorizeBrowser, menu, openBrowser, synced, unlock } from "./browser";
import { buildWorker, createRuntime, origin, seed } from "./runtime";

function documentBlocks(count: number) {
  return Array.from({ length: count }, (_, i) => {
    switch (i % 100) {
      case 4:
        return {
          type: "bulletListItem",
          content: "parent",
          children: [{ type: "paragraph", content: "child" }],
        };
      case 5:
        return {
          type: "table",
          content: { type: "tableContent", rows: [{ cells: ["A", "B"] }, { cells: ["C", "D"] }] },
        };
      case 6:
        return { type: "image", props: { url: "" } };
      default:
        return { type: "paragraph", content: i === 0 ? "" : "sample " + i };
    }
  });
}

async function frames(page: Page) {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}
async function scroll(page: Page) {
  return page.locator(".bn-editor").evaluate(async (el) => {
    let box: Element | null = el;
    while (
      box &&
      !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))
    )
      box = box.parentElement;
    box ??= document.documentElement;
    if (box.scrollHeight <= box.clientHeight) throw new Error("No scroll container");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const start = performance.now();
    for (let i = 1; i <= 60; i++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      box.scrollTop = i * 20;
    }
    box.scrollTop = 0;
    return 60000 / (performance.now() - start);
  });
}

function pageSwitcher(page: Page, count: number) {
  const body = page.locator(".bn-editor");
  return async (suffix: string) => {
    const start = performance.now();
    const title = "Performance note" + suffix;
    await menu(page).getByText(title, { exact: true }).click();
    await expect(page.locator("main").getByLabel("ページタイトル")).toHaveValue(title);
    await body.waitFor();
    if (!suffix)
      await body.getByText("sample " + (count - 1), { exact: true }).waitFor({ state: "attached" });
    await frames(page);
    return performance.now() - start;
  };
}

async function run(count: number) {
  const runtime = await createRuntime(worker, true, []);
  const page = await openBrowser(browser, true, 0);
  page.setDefaultTimeout(90000);
  try {
    const fixture = await seed(
      await runtime.getD1Database("DB", "performance"),
      1,
      undefined,
      documentBlocks(count),
    );
    await fixture.insert(2, "initial");
    await page.goto(origin);
    await page.getByRole("heading", { name: "Veylo を使い始める", exact: true }).waitFor();
    await authorizeBrowser(
      page,
      fixture.bundle,
      requireValue(fixture.tokens[0]),
      fixture.clearance,
    );
    await unlock(page, fixture.recoveryKey);
    await synced(page);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Performance.enable");
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    const metrics = async () =>
      Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics
          .filter((m) =>
            ["TaskDuration", "JSHeapUsedSize", "LayoutDuration", "RecalcStyleDuration"].includes(
              m.name,
            ),
          )
          .map((m) => [m.name, m.value]),
      );
    const body = page.locator(".bn-editor");
    const switchTo = pageSwitcher(page, count);
    await switchTo(" 2");
    await page.evaluate(() => window.veyloPerformance?.());
    const initial = await metrics();
    const cold = await switchTo("");
    await expect(body).toContainText("sample " + (count - 1));
    await switchTo(" 2");
    const warm = await switchTo("");
    const loaded = await metrics();
    const fps = await scroll(page);
    console.error({ count, cold, warm, fps });
    await body.press("Control+Home");
    const open = performance.now();
    await page.keyboard.type("/");
    await page.getByRole("listbox", { name: "ブロックを挿入" }).waitFor({ timeout: 90000 });
    await frames(page);
    const slash = performance.now() - open;
    await page.keyboard.press("Escape");
    await page.keyboard.press("Backspace");
    await page.waitForTimeout(1200);
    await synced(page);
    console.error({ slash });
    const load = await page.evaluate(() => window.veyloPerformance?.() ?? []);
    const before = await metrics();
    const version = await fixture.hotVersion();
    const syncHttp: number[] = [];
    page.on("requestfinished", (request) => {
      if (new URL(request.url()).pathname === "/api/sync")
        syncHttp.push(request.timing().responseEnd);
    });
    const times: number[] = [];
    const input = count === 10000 ? "abcd" : "abcdefghijklmnopqrst";
    for (const letter of input) {
      const start = performance.now();
      await page.keyboard.type(letter);
      await frames(page);
      times.push(performance.now() - start);
    }
    const end = performance.now();
    await expect
      .poll(
        async () => (await fixture.hotVersion()) > version && (await fixture.containsText(input)),
        { timeout: 120000 },
      )
      .toBe(true);

    await synced(page);
    const settled = performance.now() - end;
    const syncHttpMs = syncHttp.reduce((a, b) => a + b, 0);
    const after = await metrics();
    const samples = await page.evaluate(() => window.veyloPerformance?.() ?? []);
    // Collect only after timing ends, so GC does not affect the input samples.
    await cdp.send("HeapProfiler.collectGarbage");
    const retained = await metrics();
    const sum = (name: string) =>
      samples.filter((s) => s.metric === name).reduce((n, s) => n + s.ms, 0);
    const bytes = await fixture.updateBytes();
    const revisions = (await fixture.hotVersion()) - version;
    await switchTo(" 2");
    await switchTo("");
    await expect(body).toContainText(input);
    console.log(
      JSON.stringify({
        count,
        cold,
        warm,
        fps,
        slash,
        initial,
        loaded,
        before,
        after,
        retained,
        times,
        syncHttpMs,
        revisions,
        settled,
        bytes,
        loadLong: load.filter((s) => s.metric === "longTask").length,
        long: sum("longTask"),
        idb: sum("indexedDb"),
        encrypt: sum("encrypt"),
      }),
    );
  } finally {
    await page.context().close();
    await runtime.dispose();
  }
}
const worker = await buildWorker();
const browser = await chromium.launch({
  args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"],
});
try {
  console.error(browser.version());
  const sizes = [100, 1000, 10000];
  const selected = process.env.PERF_BLOCKS;
  if (selected && !sizes.includes(Number(selected))) throw new Error("Invalid PERF_BLOCKS");
  for (const count of selected ? [Number(selected)] : sizes) await run(count);
} finally {
  await browser.close();
}
