import { VaultHistory } from "@/application/pages/vault-history.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { VaultCore } from "@/application/vault-core.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { createItem } from "../../packages/core/src/index";
import { encryptItem, setup } from "../../packages/crypto/src/index";
import { requireValue, type EncryptedItem } from "../../packages/shared/src/index";
import { LocalStore } from "../../packages/storage/src/index";

export interface HistoryOperationMetrics {
  operation: string;
  ms: number;
  returnedCount: number;
  idbTransactions: number;
  idbRequests: number;
  idbReadRows: number;
  idbRowsByStore: Record<string, number>;
  decryptCalls: number;
  jsHeapUsedBytes: number | null;
}

export interface SaveMetrics {
  samples: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  idbTransactionsPerSave: number;
  idbRequestsPerSave: number;
  idbReadRowsPerSave: number;
  jsHeapUsedBytes: number | null;
}

export interface LocalOrderCandidateMetrics {
  strategy: "count" | "latestKey" | "itemCounter";
  samples: number;
  p50Ms: number;
  p95Ms: number;
  avgMs: number;
  idbRequestsPerOp: number;
}

export interface RevisionScaleReport {
  revisions: number;
  pageSize: number;
  initialHistory: HistoryOperationMetrics;
  loadMoreHistory: HistoryOperationMetrics | null;
  saveRevision: SaveMetrics;
  localOrderCandidates: LocalOrderCandidateMetrics[];
}

declare global {
  interface Window {
    gc?: () => void;
    __veyloHeapBytes?: () => Promise<number>;
    runLocalRevisionsBench?: (revisions: number, pageSize: number) => Promise<RevisionScaleReport>;
  }
}

interface ProbeCounters {
  idbTransactions: number;
  idbRequests: number;
  idbRowsByStore: Record<string, number>;
  decryptCalls: number;
}

function createProbe(dbNamePrefix: string) {
  const counters: ProbeCounters = {
    idbTransactions: 0,
    idbRequests: 0,
    idbRowsByStore: {},
    decryptCalls: 0,
  };
  let active = false;

  const addRows = (storeName: string, count: number) => {
    if (!active || count <= 0) return;
    counters.idbRowsByStore[storeName] = (counters.idbRowsByStore[storeName] ?? 0) + count;
  };

  const origTx = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args) {
    if (active && this.name.startsWith(dbNamePrefix)) {
      counters.idbTransactions++;
    }
    return Reflect.apply(origTx, this, args) as IDBTransaction;
  };

  const wrapReadTarget = (proto: {
    get: unknown;
    getAll: unknown;
    count: unknown;
    openCursor: unknown;
    openKeyCursor: unknown;
  }) => {
    const origGet = proto.get as (this: IDBObjectStore | IDBIndex, ...args: unknown[]) => IDBRequest;
    proto.get = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
      const req = origGet.apply(this, args);
      if (active) {
        counters.idbRequests++;
        const storeName = "objectStore" in this ? this.objectStore.name : this.name;
        req.addEventListener(
          "success",
          () => {
            if (req.result !== undefined) addRows(storeName, 1);
          },
          { once: true },
        );
      }
      return req;
    };

    const origGetAll = proto.getAll as (
      this: IDBObjectStore | IDBIndex,
      ...args: unknown[]
    ) => IDBRequest;
    proto.getAll = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
      const req = origGetAll.apply(this, args);
      if (active) {
        counters.idbRequests++;
        const storeName = "objectStore" in this ? this.objectStore.name : this.name;
        req.addEventListener(
          "success",
          () => {
            if (Array.isArray(req.result)) addRows(storeName, req.result.length);
          },
          { once: true },
        );
      }
      return req;
    };

    const origCount = proto.count as (
      this: IDBObjectStore | IDBIndex,
      ...args: unknown[]
    ) => IDBRequest;
    proto.count = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
      const req = origCount.apply(this, args);
      if (active) {
        counters.idbRequests++;
      }
      return req;
    };

    const wrapCursor = (name: "openCursor" | "openKeyCursor") => {
      const orig = proto[name] as (
        this: IDBObjectStore | IDBIndex,
        ...args: unknown[]
      ) => IDBRequest;
      proto[name] = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
        const req = orig.apply(this, args);
        if (active) {
          counters.idbRequests++;
          const storeName = "objectStore" in this ? this.objectStore.name : this.name;
          req.addEventListener("success", () => {
            if (req.result) addRows(storeName, 1);
          });
        }
        return req;
      };
    };
    wrapCursor("openCursor");
    wrapCursor("openKeyCursor");
  };

  wrapReadTarget(IDBObjectStore.prototype);
  wrapReadTarget(IDBIndex.prototype);

  const origPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args) {
    if (active) counters.idbRequests++;
    return Reflect.apply(origPut, this, args) as IDBRequest;
  };
  const origDelete = IDBObjectStore.prototype.delete;
  IDBObjectStore.prototype.delete = function (this: IDBObjectStore, ...args) {
    if (active) counters.idbRequests++;
    return Reflect.apply(origDelete, this, args) as IDBRequest;
  };

  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  crypto.subtle.decrypt = function (...args) {
    if (active) counters.decryptCalls++;
    return origDecrypt(...args);
  };

  return {
    reset() {
      counters.idbTransactions = 0;
      counters.idbRequests = 0;
      counters.idbRowsByStore = {};
      counters.decryptCalls = 0;
    },
    start() {
      this.reset();
      active = true;
    },
    stop(): ProbeCounters {
      active = false;
      return {
        idbTransactions: counters.idbTransactions,
        idbRequests: counters.idbRequests,
        idbRowsByStore: { ...counters.idbRowsByStore },
        decryptCalls: counters.decryptCalls,
      };
    },
  };
}

async function measureHeap(): Promise<number | null> {
  if (typeof window.gc === "function") {
    window.gc();
    await new Promise((r) => setTimeout(r, 20));
    window.gc();
  }
  if (typeof window.__veyloHeapBytes === "function") {
    return window.__veyloHeapBytes();
  }
  return null;
}

function percentile(sorted: number[], p: number) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return Number((sorted[index] ?? 0).toFixed(3));
}

function idbReq<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.addEventListener("success", () => resolve(req.result), { once: true });
    req.addEventListener("error", () => reject(req.error ?? new Error("IDB request failed")), {
      once: true,
    });
  });
}

async function benchmarkLocalOrderCandidates(
  revisions: number,
): Promise<LocalOrderCandidateMetrics[]> {
  const dbName = `perf-local-order-${revisions}-${crypto.randomUUID()}`;
  const open = indexedDB.open(dbName, 1);
  open.addEventListener(
    "upgradeneeded",
    () => {
      const db = open.result;
      const rev = db.createObjectStore("revisions", { keyPath: "id" });
      rev.createIndex("itemId", "itemId");
      rev.createIndex("itemLocalOrder", ["itemId", "localOrder"]);
      db.createObjectStore("items", { keyPath: "id" });
    },
    { once: true },
  );
  const rawDb = await idbReq(open);
  try {
    const seedTx = rawDb.transaction(["revisions", "items"], "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      seedTx.addEventListener("complete", () => resolve(), { once: true });
      seedTx.addEventListener("abort", () => reject(seedTx.error ?? new Error("seed failed")), {
        once: true,
      });
    });
    const revStore = seedTx.objectStore("revisions");
    for (let i = 1; i <= revisions; i++) {
      revStore.put({ id: `rev-${i}`, itemId: "memo", localOrder: i });
    }
    seedTx.objectStore("items").put({ id: "memo", version: 0, lastLocalOrder: revisions });
    await done;

    const runStrategy = async (
      strategy: "count" | "latestKey" | "itemCounter",
      idbRequestsPerOp: number,
      op: () => Promise<number>,
    ): Promise<LocalOrderCandidateMetrics> => {
      const samples = 40;
      const times: number[] = [];
      for (let i = 0; i < samples + 1; i++) {
        const t0 = performance.now();
        const value = await op();
        const elapsed = performance.now() - t0;
        if (value !== revisions) throw new Error(`Unexpected value ${value} for ${strategy}`);
        if (i > 0) times.push(elapsed);
      }
      times.sort((a, b) => a - b);
      const avg = times.reduce((a, b) => a + b, 0) / times.length;
      return {
        strategy,
        samples,
        p50Ms: percentile(times, 0.5),
        p95Ms: percentile(times, 0.95),
        avgMs: Number(avg.toFixed(3)),
        idbRequestsPerOp,
      };
    };

    const countResult = await runStrategy("count", 1, () =>
      idbReq(rawDb.transaction("revisions").objectStore("revisions").index("itemId").count("memo")),
    );
    const latestKeyResult = await runStrategy("latestKey", 1, async () => {
      const range = IDBKeyRange.bound(["memo", 0], ["memo", Number.MAX_SAFE_INTEGER]);
      const cursor = await idbReq(
        rawDb
          .transaction("revisions")
          .objectStore("revisions")
          .index("itemLocalOrder")
          .openKeyCursor(range, "prev"),
      );
      const key = cursor?.key;
      return Array.isArray(key) && typeof key[1] === "number" ? key[1] : 0;
    });
    const itemCounterResult = await runStrategy("itemCounter", 1, async () => {
      const row = (await idbReq(
        rawDb.transaction("items").objectStore("items").get("memo"),
      )) as { lastLocalOrder?: number } | undefined;
      return row?.lastLocalOrder ?? 0;
    });

    return [countResult, latestKeyResult, itemCounterResult];
  } finally {
    rawDb.close();
    indexedDB.deleteDatabase(dbName);
  }
}

const probe = createProbe("perf-veylo-revisions-");

async function runLocalRevisionsBench(
  revisions: number,
  pageSize: number,
): Promise<RevisionScaleReport> {
  const dbName = `perf-veylo-revisions-${revisions}-${crypto.randomUUID()}`;
  const store = new LocalStore(dbName);
  await store.open();
  try {
    const initial = await setup("bench-password-1234");
    const vault = initial.bundle.vaults[0];
    const keys = initial.keys;
    const key = requireValue(keys.get(vault.id));

    const baseItem = createItem();
    const basePayload = {
      ...baseItem,
      title: "Benchmark Page",
      blocks: [
        {
          id: crypto.randomUUID(),
          type: "paragraph",
          content: [{ type: "text", text: "x".repeat(512), styles: {} }],
        },
      ],
    };
    const confirmedCount = Math.max(0, revisions - 5);
    const rows: {
      id: string;
      itemId: string;
      item: EncryptedItem;
      version?: number;
      baseVersion?: number;
      localOrder?: number;
    }[] = [];
    const baseTime = 1_700_000_000_000;
    const origNow = Date.now;
    try {
      for (let i = 1; i <= revisions; i++) {
        Date.now = () => baseTime + i * 1000;
        const encrypted = await encryptItem(key, vault.id, 1, baseItem.id, {
          ...basePayload,
          title: `Benchmark Page v${i}`,
        });
        if (i <= confirmedCount) {
          rows.push({
            id: encrypted.revisionId,
            itemId: baseItem.id,
            item: encrypted,
            version: i,
            localOrder: i,
          });
        } else {
          rows.push({
            id: encrypted.revisionId,
            itemId: baseItem.id,
            item: encrypted,
            baseVersion: confirmedCount,
            localOrder: i,
          });
        }
      }
    } finally {
      Date.now = origNow;
    }
    // Seed in chunks to avoid giant single transaction stalls.
    for (let offset = 0; offset < rows.length; offset += 2000) {
      await store.revisions.bulkPut(rows.slice(offset, offset + 2000));
    }
    const latestRow = rows[rows.length - 1];
    await store.items.put({
      id: baseItem.id,
      item: latestRow.item,
      version: confirmedCount,
    });

    const runtime = new VaultRuntime();
    runtime.store = store;
    runtime.keys = keys;
    runtime.generation = 1;
    useVault.setState({ phase: "open" });
    const core = new VaultCore(runtime, () => actions);
    const historyActions = new VaultHistory(runtime, () => actions);
    const actions = {
      assertOpenGeneration: core.assertOpenGeneration,
      isOpenGeneration: core.isOpenGeneration,
    } as unknown as VaultActions;

    // 1. Initial history load
    await measureHeap();
    probe.start();
    const t0 = performance.now();
    const firstResult: unknown = await (
      historyActions.history as (
        itemId: string,
        options?: { limit?: number; cursor?: unknown },
      ) => Promise<unknown>
    )(baseItem.id, { limit: pageSize });
    const initialMs = performance.now() - t0;
    const initialCounts = probe.stop();
    const initialHeap = await measureHeap();

    const isPaged =
      typeof firstResult === "object" &&
      firstResult !== null &&
      "items" in firstResult &&
      Array.isArray((firstResult as { items: unknown }).items);

    const firstItems = isPaged
      ? (firstResult as { items: unknown[] }).items
      : (firstResult as unknown[]);
    const nextCursor =
      isPaged && "nextCursor" in firstResult
        ? (firstResult as { nextCursor?: unknown }).nextCursor ?? null
        : null;

    const initialHistory: HistoryOperationMetrics = {
      operation: "initialHistory",
      ms: Number(initialMs.toFixed(2)),
      returnedCount: firstItems.length,
      idbTransactions: initialCounts.idbTransactions,
      idbRequests: initialCounts.idbRequests,
      idbReadRows: Object.values(initialCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      idbRowsByStore: initialCounts.idbRowsByStore,
      decryptCalls: initialCounts.decryptCalls,
      jsHeapUsedBytes: initialHeap,
    };

    // 2. Load more history (if paged)
    let loadMoreHistory: HistoryOperationMetrics | null = null;
    if (isPaged && nextCursor) {
      probe.start();
      const t1 = performance.now();
      const secondResult = (await (
        historyActions.history as (
          itemId: string,
          options?: { limit?: number; cursor?: unknown },
        ) => Promise<{ items: unknown[] }>
      )(baseItem.id, { limit: pageSize, cursor: nextCursor })) as { items: unknown[] };
      const moreMs = performance.now() - t1;
      const moreCounts = probe.stop();
      const moreHeap = await measureHeap();
      loadMoreHistory = {
        operation: "loadMoreHistory",
        ms: Number(moreMs.toFixed(2)),
        returnedCount: secondResult.items.length,
        idbTransactions: moreCounts.idbTransactions,
        idbRequests: moreCounts.idbRequests,
        idbReadRows: Object.values(moreCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
        idbRowsByStore: moreCounts.idbRowsByStore,
        decryptCalls: moreCounts.decryptCalls,
        jsHeapUsedBytes: moreHeap,
      };
    }

    // 3. LocalStore.save() at scale (20 samples after 1 warm-up)
    const saveSamples = 20;
    const saveTimes: number[] = [];
    let totalSaveTx = 0;
    let totalSaveReq = 0;
    let totalSaveReadRows = 0;
    for (let i = 0; i < saveSamples + 1; i++) {
      const nextEncrypted = await encryptItem(key, vault.id, 1, baseItem.id, {
        ...basePayload,
        title: `Benchmark Save ${i}`,
      });
      if (i > 0) probe.start();
      const ts = performance.now();
      await store.save(nextEncrypted);
      const elapsed = performance.now() - ts;
      if (i > 0) {
        const c = probe.stop();
        saveTimes.push(elapsed);
        totalSaveTx += c.idbTransactions;
        totalSaveReq += c.idbRequests;
        totalSaveReadRows += Object.values(c.idbRowsByStore).reduce((a, b) => a + b, 0);
      }
    }
    saveTimes.sort((a, b) => a - b);
    const saveHeap = await measureHeap();
    const saveRevision: SaveMetrics = {
      samples: saveSamples,
      p50Ms: percentile(saveTimes, 0.5),
      p95Ms: percentile(saveTimes, 0.95),
      avgMs: Number((saveTimes.reduce((a, b) => a + b, 0) / saveTimes.length).toFixed(3)),
      idbTransactionsPerSave: Number((totalSaveTx / saveSamples).toFixed(2)),
      idbRequestsPerSave: Number((totalSaveReq / saveSamples).toFixed(2)),
      idbReadRowsPerSave: Number((totalSaveReadRows / saveSamples).toFixed(2)),
      jsHeapUsedBytes: saveHeap,
    };

    // 4. Direct comparison of localOrder allocation strategies
    const localOrderCandidates = await benchmarkLocalOrderCandidates(revisions);

    return {
      revisions,
      pageSize,
      initialHistory,
      loadMoreHistory,
      saveRevision,
      localOrderCandidates,
    };
  } finally {
    await store.delete();
  }
}

window.runLocalRevisionsBench = runLocalRevisionsBench;
