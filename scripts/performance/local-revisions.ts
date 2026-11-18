import { chromium } from "@playwright/test";

async function measure(history: number) {
  const request = <T>(pending: IDBRequest<T>) =>
    new Promise<T>((resolve, reject) => {
      pending.addEventListener("success", () => resolve(pending.result), { once: true });
      pending.addEventListener(
        "error",
        () => reject(pending.error ?? new Error(`IndexedDB failed for history ${history}`)),
        { once: true },
      );
    });
  const time = async (name: string, operation: () => Promise<number | undefined>) => {
    const times = [];
    for (let sample = 0; sample < 41; sample++) {
      const start = performance.now();
      if ((await operation()) !== history) throw new Error("Unexpected revision order");
      if (sample > 0) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    return { name, p50Ms: times[19], p95Ms: times[37] };
  };
  const open = indexedDB.open(`performance-revisions-${history}`, 1);
  open.addEventListener(
    "upgradeneeded",
    () => {
      const revisions = open.result.createObjectStore("revisions", { keyPath: "id" });
      revisions.createIndex("itemId", "itemId");
      revisions.createIndex("localOrder", ["itemId", "localOrder"]);
    },
    { once: true },
  );
  const db = await request(open);
  const seed = db.transaction("revisions", "readwrite");
  const seeded = new Promise<void>((resolve, reject) => {
    seed.addEventListener("complete", () => resolve(), { once: true });
    seed.addEventListener("abort", () => reject(seed.error ?? new Error("IndexedDB seed failed")), {
      once: true,
    });
  });
  const store = seed.objectStore("revisions");
  for (let localOrder = 1; localOrder <= history; localOrder++) {
    store.put({ id: crypto.randomUUID(), itemId: "memo", localOrder });
  }
  await seeded;
  try {
    const count = () =>
      request(db.transaction("revisions").objectStore("revisions").index("itemId").count("memo"));
    const latest = async () => {
      const range = IDBKeyRange.bound(["memo", 0], ["memo", Number.MAX_SAFE_INTEGER]);
      const index = db.transaction("revisions").objectStore("revisions").index("localOrder");
      const key = (await request(index.openKeyCursor(range, "prev")))?.key;
      return Array.isArray(key) && typeof key[1] === "number" ? key[1] : undefined;
    };
    return { history, results: [await time("count", count), await time("latest", latest)] };
  } finally {
    db.close();
  }
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  await page.route("https://performance.invalid/", (route) =>
    route.fulfill({ body: "<!doctype html>" }),
  );
  await page.goto("https://performance.invalid/");
  const results = [];
  for (const history of [100, 1000, 10_000]) results.push(await page.evaluate(measure, history));
  console.log(JSON.stringify(results, null, 2));
} finally {
  await browser.close();
}
