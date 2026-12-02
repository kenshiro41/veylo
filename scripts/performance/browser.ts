import type { Browser, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import type { KeyBundle } from "../../packages/shared/src/index";
import { origin } from "./runtime";

export type Sample = { metric: string; ms: number; at: number; bytes?: number };
declare global {
  interface Window {
    veyloPerformance?: () => Sample[];
  }
}

function installProbe() {
  let samples: Sample[] = [];
  const record = (metric: string, start: number, end: number, bytes?: number) =>
    samples.push({ metric, ms: end - start, at: performance.timeOrigin + end, bytes });
  window.veyloPerformance = () => {
    const current = samples;
    samples = [];
    return current;
  };
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      record("longTask", entry.startTime, entry.startTime + entry.duration);
    }
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((entries) => {
    for (const entry of entries.getEntries()) {
      if (!(entry instanceof PerformanceResourceTiming)) continue;
      const url = new URL(entry.name);
      if (url.origin === location.origin && url.pathname.endsWith(".js"))
        record("javascript", entry.startTime, entry.responseEnd, entry.encodedBodySize);
    }
  }).observe({ type: "resource", buffered: true });

  const timestamp = console.timeStamp;
  console.timeStamp = (...args: unknown[]) => {
    const [name, start, end] = args;
    if (name === "Commit" && typeof start === "number" && typeof end === "number")
      record("reactCommit", start, end);
    Reflect.apply(timestamp, console, args);
  };

  const transaction: unknown = Reflect.get(IDBDatabase.prototype, "transaction");
  if (typeof transaction !== "function") throw new Error("Missing IndexedDB transaction");
  IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args) {
    const start = performance.now();
    const tx: unknown = Reflect.apply(transaction, this, args);
    if (!(tx instanceof IDBTransaction)) throw new Error("Invalid IndexedDB transaction");
    tx.addEventListener("complete", () => record("indexedDb", start, performance.now()), {
      once: true,
    });
    tx.addEventListener("abort", () => record("indexedDbAbort", start, performance.now()), {
      once: true,
    });
    return tx;
  };

  for (const method of ["encrypt", "decrypt"] as const) {
    const original = SubtleCrypto.prototype[method];
    SubtleCrypto.prototype[method] = async function (this: SubtleCrypto, ...args) {
      const start = performance.now();
      try {
        return await original.apply(this, args);
      } finally {
        record(method, start, performance.now());
      }
    };
  }
}

export async function openBrowser(browsers: Browser, details: boolean, latency: number) {
  const context = await browsers.newContext({ serviceWorkers: "block" });
  const probe = await context.newPage();
  const osOnline = await probe.evaluate(() => navigator.onLine);
  await probe.close();
  if (!osOnline) {
    await context.addInitScript(() => {
      let simulatedOnline = true;
      window.addEventListener("offline", () => {
        simulatedOnline = false;
      });
      window.addEventListener("online", () => {
        simulatedOnline = true;
      });
      Object.defineProperty(Navigator.prototype, "onLine", {
        configurable: true,
        get() {
          return simulatedOnline;
        },
      });
    });
    const originalSetOffline = context.setOffline.bind(context);
    context.setOffline = async (offline: boolean) => {
      await originalSetOffline(offline);
      await Promise.all(
        context.pages().map((target) =>
          target
            .evaluate((isOffline) => {
              window.dispatchEvent(new Event(isOffline ? "offline" : "online"));
            }, offline)
            .catch(() => {}),
        ),
      );
    };
  }
  const page = await context.newPage();
  if (details) await page.addInitScript(installProbe);
  if (latency) {
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency,
      downloadThroughput: 10_000_000,
      uploadThroughput: 10_000_000,
    });
  }
  return page;
}

export async function authorizeBrowser(
  page: Page,
  bundle: KeyBundle,
  token: string,
  clearance: string,
) {
  await page.evaluate(
    (value) =>
      new Promise<void>((resolve, reject) => {
        localStorage.setItem(
          "veylo-accounts-v1",
          JSON.stringify({
            v: 1,
            activeAccountId: value.id,
            pendingLogoutAccountId: null,
            accounts: [{ id: value.id, kind: "cloud", lastActiveAt: Date.now() }],
          }),
        );
        const request = indexedDB.open(`veylo-account-${value.id}`, 20);
        request.addEventListener("upgradeneeded", () => {
          const db = request.result;
          if (!db.objectStoreNames.contains("items")) {
            db.createObjectStore("items", { keyPath: "id" }).createIndex(
              "item.vaultId",
              "item.vaultId",
            );
          }
          if (!db.objectStoreNames.contains("queue")) {
            const queue = db.createObjectStore("queue", { keyPath: "id" });
            queue.createIndex("item.id", "item.id");
            queue.createIndex("item.vaultId", "item.vaultId");
          }
          if (!db.objectStoreNames.contains("conflicts")) {
            db.createObjectStore("conflicts", { keyPath: "id" }).createIndex(
              "local.vaultId",
              "local.vaultId",
            );
          }
          if (!db.objectStoreNames.contains("revisions")) {
            db.createObjectStore("revisions", { keyPath: "id" }).createIndex("itemId", "itemId");
          }
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
          if (!db.objectStoreNames.contains("attachments")) {
            db.createObjectStore("attachments", { keyPath: "id" }).createIndex("uploaded", "uploaded");
          }
        });
        request.addEventListener(
          "error",
          () => reject(new Error("PERF could not open IndexedDB")),
          { once: true },
        );
        request.addEventListener(
          "success",
          () => {
            const db = request.result;
            const transaction = db.transaction("meta", "readwrite");
            transaction.objectStore("meta").put({ key: "bundle", value });
            transaction.addEventListener(
              "complete",
              () => {
                db.close();
                resolve();
              },
              { once: true },
            );
            transaction.addEventListener(
              "abort",
              () => {
                db.close();
                reject(new Error("PERF could not seed IndexedDB"));
              },
              { once: true },
            );
          },
          { once: true },
        );
      }),
    bundle,
  );
  await page.context().addCookies([
    { name: "veylo_session", value: token, url: origin, httpOnly: true },
    { name: "veylo_human", value: clearance, url: origin, httpOnly: true },
  ]);
  const checked = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/keys",
  );
  await page.reload();
  if (!(await checked).ok()) throw new Error("PERF could not load vault keys");
}

export const synced = (page: Page, timeout = 120_000) =>
  expect(page.getByTestId("sync-status-button")).toHaveAccessibleName("同期済み", { timeout });

export async function unlock(page: Page, recoveryKey: string) {
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "アクセスを回復する", exact: true }).click();
  await page.getByLabel("復旧キー", { exact: true }).fill(recoveryKey);
  await page.getByRole("button", { name: "保管庫を解除", exact: true }).click();
  await page.getByRole("navigation", { name: "ページ一覧" }).waitFor();
}

export function menu(page: Page) {
  return page.getByRole("navigation", { name: "ページ一覧" });
}

export async function openMemo(page: Page) {
  await menu(page).getByText("Performance note", { exact: true }).click();
  await page.locator(".bn-editor").waitFor();
}

export async function edit(page: Page, text: string, delay = 0) {
  await page.locator(".bn-editor").press("Control+End");
  await page.locator(".bn-editor").press("Enter");
  await page.keyboard.type(text, { delay });
}

export async function clientMetrics(page: Page, start: number, end: number) {
  if (page.isClosed()) return [];
  return (await page.evaluate(() => window.veyloPerformance?.() ?? [])).filter(
    (sample) => sample.at >= start && sample.at <= end,
  );
}
