import { VaultAccount } from "@/application/account/vault-account.client";
import { VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { VaultDevices } from "@/application/devices/vault-devices.client";
import { VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { VaultHistory } from "@/application/pages/vault-history.client";
import { VaultPages } from "@/application/pages/vault-pages.client";
import { VaultReading } from "@/application/pages/vault-reading.client";
import { VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { VaultCore } from "@/application/vault-core.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import { createItem } from "../../packages/core/src/index";
import {
  encryptItem,
  generateRecoveryKey,
  setupSyncedVault,
} from "../../packages/crypto/src/index";
import { requireValue, type EncryptedItem } from "../../packages/shared/src/index";
import { LocalStore, withHistoryOrder } from "../../packages/storage/src/index";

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

export interface SingleOperationMetrics {
  operation: string;
  ms: number;
  idbTransactions: number;
  idbRequests: number;
  idbReadRows: number;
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
  upgradeV2ToV3: SingleOperationMetrics;
  firstSaveAfterUpgrade: SingleOperationMetrics;
  firstSaveRemoteOnlyAfterUpgrade: SingleOperationMetrics;
  firstSaveAfterRemoteApply: SingleOperationMetrics;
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

async function seedV2Database(
  dbName: string,
  itemId: string,
  latestItem: EncryptedItem,
  confirmedCount: number,
  rows: {
    id: string;
    itemId: string;
    item: EncryptedItem;
    version?: number;
    baseVersion?: number;
    localOrder?: number;
  }[],
) {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(dbName, 20);
    req.addEventListener(
      "upgradeneeded",
      () => {
        const rawDb = req.result;
        rawDb
          .createObjectStore("items", { keyPath: "id" })
          .createIndex("item.vaultId", "item.vaultId");
        const queueStore = rawDb.createObjectStore("queue", { keyPath: "id" });
        queueStore.createIndex("item.id", "item.id");
        queueStore.createIndex("item.vaultId", "item.vaultId");
        rawDb
          .createObjectStore("conflicts", { keyPath: "id" })
          .createIndex("local.vaultId", "local.vaultId");
        rawDb.createObjectStore("revisions", { keyPath: "id" }).createIndex("itemId", "itemId");
        rawDb.createObjectStore("meta", { keyPath: "key" });
        rawDb
          .createObjectStore("attachments", { keyPath: "id" })
          .createIndex("uploaded", "uploaded");
      },
      { once: true },
    );
    req.addEventListener("error", () => reject(req.error ?? new Error("v2 open failed")), {
      once: true,
    });
    req.addEventListener(
      "success",
      () => {
        const rawDb = req.result;
        const tx = rawDb.transaction(["items", "revisions"], "readwrite");
        tx.objectStore("items").put({ id: itemId, item: latestItem, version: confirmedCount });
        const revStore = tx.objectStore("revisions");
        for (const row of rows) revStore.put(row);
        tx.addEventListener(
          "complete",
          () => {
            rawDb.close();
            resolve();
          },
          { once: true },
        );
        tx.addEventListener("abort", () => reject(tx.error ?? new Error("v2 seed failed")), {
          once: true,
        });
      },
      { once: true },
    );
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

function buildActions() {
  const runtime = new VaultRuntime();
  let actions!: VaultActions;
  const getActions = () => actions;
  const lifecycle = new VaultLifecycle(runtime, getActions);
  const workspaces = new VaultWorkspaces(runtime, getActions);
  const reading = new VaultReading(runtime, getActions);
  const pages = new VaultPages(runtime, getActions);
  const sync = new VaultSync(runtime, getActions);
  const account = new VaultAccount(runtime, getActions);
  const devices = new VaultDevices(runtime, getActions);
  const history = new VaultHistory(runtime, getActions);
  const attachments = new VaultAttachments(runtime, getActions);
  const core = new VaultCore(runtime, getActions);
  actions = {
    initialize: lifecycle.initialize,
    isOfflineOrUnauthenticated: lifecycle.isOfflineOrUnauthenticated,
    initializeVault: lifecycle.initializeVault,
    openLocalAccount: lifecycle.openLocalAccount,
    closeLocalAccount: lifecycle.closeLocalAccount,
    createLocalVault: lifecycle.createLocalVault,
    createSyncedVault: lifecycle.createSyncedVault,
    openVault: lifecycle.openVault,
    openWithAccessKey: lifecycle.openWithAccessKey,
    lockVault: lifecycle.lockVault,
    rotate: lifecycle.rotate,
    cachedWorkspaces: workspaces.cachedWorkspaces,
    fetchWorkspaces: workspaces.fetchWorkspaces,
    loadWorkspaces: workspaces.loadWorkspaces,
    workspaceState: workspaces.workspaceState,
    updateWorkspaces: workspaces.updateWorkspaces,
    switchWorkspace: workspaces.switchWorkspace,
    requireWorkspaceCloud: workspaces.requireWorkspaceCloud,
    createWorkspace: workspaces.createWorkspace,
    renameWorkspace: workspaces.renameWorkspace,
    inviteToWorkspace: workspaces.inviteToWorkspace,
    stopSharing: workspaces.stopSharing,
    joinWorkspace: workspaces.joinWorkspace,
    incomingCandidate: reading.incomingCandidate,
    assertPageIdentity: reading.assertPageIdentity,
    validateCandidatePage: reading.validateCandidatePage,
    validateIncomingItem: reading.validateIncomingItem,
    assertKnownVaultId: reading.assertKnownVaultId,
    assertKnownVault: reading.assertKnownVault,
    refreshPage: reading.refreshPage,
    evictIdlePageDocuments: reading.evictIdlePageDocuments,
    ensurePageDocument: reading.ensurePageDocument,
    recordLocalSave: reading.recordLocalSave,
    recordLoadedVault: reading.recordLoadedVault,
    recordImportedPages: reading.recordImportedPages,
    cacheVerifiedNavigation: reading.cacheVerifiedNavigation,
    refresh: reading.refresh,
    save: pages.save,
    updatePage: pages.updatePage,
    retryLocalSaves: pages.retryLocalSaves,
    add: pages.add,
    movePage: pages.movePage,
    importNotion: pages.importNotion,
    remove: pages.remove,
    mergeConflictPage: sync.mergeConflictPage,
    mergeConflict: sync.mergeConflict,
    mergeConflicts: sync.mergeConflicts,
    reportSyncFailure: sync.reportSyncFailure,
    syncInBackground: sync.syncInBackground,
    syncNow: sync.syncNow,
    syncHint: sync.syncHint,
    syncStatus: sync.syncStatus,
    syncSelection: sync.syncSelection,
    syncUpdate: sync.syncUpdate,
    hydratePages: sync.hydratePages,
    syncForBackup: sync.syncForBackup,
    hasPendingSync: sync.hasPendingSync,
    resetSyncQueue: sync.resetSyncQueue,
    pollSync: sync.pollSync,
    resumeSync: sync.resumeSync,
    shouldSyncAgain: sync.shouldSyncAgain,
    syncIteration: sync.syncIteration,
    upgradeQueuedItems: sync.upgradeQueuedItems,
    uploadPendingAttachment: sync.uploadPendingAttachment,
    syncVault: sync.syncVault,
    runSync: sync.runSync,
    connect: account.connect,
    unlockWithPasskey: account.unlockWithPasskey,
    approveDevice: devices.approveDevice,
    confirmDeviceApproval: account.confirmDeviceApproval,
    renewDeviceApproval: account.renewDeviceApproval,
    devicePairingCode: devices.devicePairingCode,
    pinPeerDevice: devices.pinPeerDevice,
    rejectDevice: devices.rejectDevice,
    revokeDevice: devices.revokeDevice,
    recoverDevice: devices.recoverDevice,
    registerRecoveryKey: devices.registerRecoveryKey,
    migrateToPasskey: account.migrateToPasskey,
    migrateLegacyLocalVault: account.migrateLegacyLocalVault,
    addPasskey: account.addPasskey,
    listLocalPasskeys: account.listLocalPasskeys,
    revokePasskey: account.revokePasskey,
    clearPendingPasskey: account.clearPendingPasskey,
    refreshSession: account.refreshSession,
    saveKeyBundle: account.saveKeyBundle,
    pendingKeys: account.pendingKeys,
    connectKeys: account.connectKeys,
    checkApproval: account.checkApproval,
    handlePendingApprovalOutcome: account.handlePendingApprovalOutcome,
    verifyMaster: account.verifyMaster,
    requireKeyChangeCloud: account.requireKeyChangeCloud,
    backup: account.backup,
    restore: account.restore,
    disconnect: account.disconnect,
    logout: account.logout,
    handleRemoteLogoutStart: account.handleRemoteLogoutStart,
    handleRemoteLogout: account.handleRemoteLogout,
    deleteLocalData: account.deleteLocalData,
    handleRemoteDeleteLocal: account.handleRemoteDeleteLocal,
    lockRevokedDevice: account.lockRevokedDevice,
    clearCloudSession: account.clearCloudSession,
    history: history.history,
    conflicts: history.conflicts,
    encryptConflictChoice: history.encryptConflictChoice,
    commitConflict: history.commitConflict,
    resolveStoredConflict: history.resolveStoredConflict,
    resolve: history.resolve,
    uploadAttachment: attachments.uploadAttachment,
    attachmentMimeType: attachments.attachmentMimeType,
    attachmentUrl: attachments.attachmentUrl,
    loadAttachment: attachments.loadAttachment,
    quarantinedAttachments: attachments.quarantinedAttachments,
    recoverQuarantinedAttachment: attachments.recoverQuarantinedAttachment,
    discardQuarantinedAttachment: attachments.discardQuarantinedAttachment,
    assertNotLocked: core.assertNotLocked,
    isOpenGeneration: core.isOpenGeneration,
    assertOpenGeneration: core.assertOpenGeneration,
    markPageDirty: core.markPageDirty,
    savedPage: core.savedPage,
    failedSave: core.failedSave,
    assertSaved: core.assertSaved,
    hasPageDocument: core.hasPageDocument,
    pageDocument: core.pageDocument,
    watchVault: core.watchVault,
    watchDevices: core.watchDevices,
    clearPages: core.clearPages,
    acquireEditor: core.acquireEditor,
    releaseEditor: core.releaseEditor,
    personalVault: core.personalVault,
    notesVault: core.notesVault,
    pendingCount: core.pendingCount,
    conflictCount: core.conflictCount,
    report: core.report,
    errorMessage: core.errorMessage,
  };
  return { runtime, actions };
}

const probe = createProbe("perf-veylo-revisions-");

async function runLocalRevisionsBench(
  revisions: number,
  pageSize: number,
): Promise<RevisionScaleReport> {
  const initial = await setupSyncedVault(generateRecoveryKey());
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
  const rawRows: {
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
        rawRows.push({
          id: encrypted.revisionId,
          itemId: baseItem.id,
          item: encrypted,
          version: i,
          localOrder: i,
        });
      } else {
        rawRows.push({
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
  const latestRow = rawRows[rawRows.length - 1];

  // A. Measure v2 -> v3 upgrade + immediate first save after upgrade
  const upgradeDbName = `perf-veylo-revisions-v2-${revisions}-${crypto.randomUUID()}`;
  await seedV2Database(upgradeDbName, baseItem.id, latestRow.item, confirmedCount, rawRows);
  const upgradedStore = new LocalStore(upgradeDbName);
  let upgradeV2ToV3: SingleOperationMetrics;
  let firstSaveAfterUpgrade: SingleOperationMetrics;
  try {
    await measureHeap();
    probe.start();
    const tu0 = performance.now();
    await upgradedStore.open();
    const upgradeMs = performance.now() - tu0;
    const upgradeCounts = probe.stop();
    const upgradeHeap = await measureHeap();
    upgradeV2ToV3 = {
      operation: "upgradeV2ToV3",
      ms: Number(upgradeMs.toFixed(2)),
      idbTransactions: upgradeCounts.idbTransactions,
      idbRequests: upgradeCounts.idbRequests,
      idbReadRows: Object.values(upgradeCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      jsHeapUsedBytes: upgradeHeap,
    };

    const firstEncrypted = await encryptItem(key, vault.id, 1, baseItem.id, {
      ...basePayload,
      title: "First Save After Upgrade",
    });
    probe.start();
    const tf0 = performance.now();
    await upgradedStore.save(firstEncrypted);
    const firstMs = performance.now() - tf0;
    const firstCounts = probe.stop();
    const firstHeap = await measureHeap();
    firstSaveAfterUpgrade = {
      operation: "firstSaveAfterUpgrade",
      ms: Number(firstMs.toFixed(2)),
      idbTransactions: firstCounts.idbTransactions,
      idbRequests: firstCounts.idbRequests,
      idbReadRows: Object.values(firstCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      jsHeapUsedBytes: firstHeap,
    };
  } finally {
    await upgradedStore.delete();
  }

  // A2. Measure v2 -> v3 upgrade + first save for remote-only history (no localOrder in revisions)
  const remoteOnlyRows = rawRows.map(({ localOrder: _omitted, baseVersion: _b, ...rest }, idx) => ({
    ...rest,
    version: idx + 1,
  }));
  const remoteV2Name = `perf-veylo-revisions-v2-remote-${revisions}-${crypto.randomUUID()}`;
  await seedV2Database(
    remoteV2Name,
    baseItem.id,
    remoteOnlyRows[remoteOnlyRows.length - 1].item,
    revisions,
    remoteOnlyRows,
  );
  const remoteUpgraded = new LocalStore(remoteV2Name);
  let firstSaveRemoteOnlyAfterUpgrade: SingleOperationMetrics;
  try {
    await remoteUpgraded.open();
    const firstRemoteEdit = await encryptItem(key, vault.id, 1, baseItem.id, {
      ...basePayload,
      title: "First Save After Remote-Only Upgrade",
    });
    probe.start();
    const tr0 = performance.now();
    await remoteUpgraded.save(firstRemoteEdit);
    const trMs = performance.now() - tr0;
    const trCounts = probe.stop();
    const trHeap = await measureHeap();
    firstSaveRemoteOnlyAfterUpgrade = {
      operation: "firstSaveRemoteOnlyAfterUpgrade",
      ms: Number(trMs.toFixed(2)),
      idbTransactions: trCounts.idbTransactions,
      idbRequests: trCounts.idbRequests,
      idbReadRows: Object.values(trCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      jsHeapUsedBytes: trHeap,
    };
  } finally {
    await remoteUpgraded.delete();
  }

  // A3. Measure fresh v3 remote apply followed by first local save
  const freshRemoteName = `perf-veylo-revisions-v3-remote-${revisions}-${crypto.randomUUID()}`;
  const freshRemoteStore = new LocalStore(freshRemoteName);
  await freshRemoteStore.open();
  let firstSaveAfterRemoteApply: SingleOperationMetrics;
  try {
    const remoteIndexed = remoteOnlyRows.slice(0, -1).map(withHistoryOrder);
    for (let offset = 0; offset < remoteIndexed.length; offset += 2000) {
      await freshRemoteStore.revisions.bulkPut(remoteIndexed.slice(offset, offset + 2000));
    }
    const lastRemote = remoteOnlyRows[remoteOnlyRows.length - 1].item;
    await freshRemoteStore.apply({
      item: lastRemote,
      mutationId: lastRemote.revisionId,
      version: revisions,
      cursor: revisions,
    });
    const firstEditAfterApply = await encryptItem(key, vault.id, 1, baseItem.id, {
      ...basePayload,
      title: "First Save After Remote Apply",
    });
    probe.start();
    const ta0 = performance.now();
    await freshRemoteStore.save(firstEditAfterApply);
    const taMs = performance.now() - ta0;
    const taCounts = probe.stop();
    const taHeap = await measureHeap();
    firstSaveAfterRemoteApply = {
      operation: "firstSaveAfterRemoteApply",
      ms: Number(taMs.toFixed(2)),
      idbTransactions: taCounts.idbTransactions,
      idbRequests: taCounts.idbRequests,
      idbReadRows: Object.values(taCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      jsHeapUsedBytes: taHeap,
    };
  } finally {
    await freshRemoteStore.delete();
  }

  // B. Measure history paging and steady-state saves on v3 DB
  const dbName = `perf-veylo-revisions-${revisions}-${crypto.randomUUID()}`;
  const store = new LocalStore(dbName);
  await store.open();
  try {
    const indexedRows = rawRows.map(withHistoryOrder);
    for (let offset = 0; offset < indexedRows.length; offset += 2000) {
      await store.revisions.bulkPut(indexedRows.slice(offset, offset + 2000));
    }
    await store.items.put({
      id: baseItem.id,
      item: latestRow.item,
      version: confirmedCount,
      localOrder: revisions,
    });

    const { runtime, actions: historyActions } = buildActions();
    runtime.store = store;
    runtime.keys = keys;
    runtime.generation = 1;
    useVault.setState({ phase: "open" });

    // 1. Initial history load
    await measureHeap();
    probe.start();
    const t0 = performance.now();
    const firstResult = await historyActions.history(baseItem.id, { limit: pageSize });
    const initialMs = performance.now() - t0;
    const initialCounts = probe.stop();
    const initialHeap = await measureHeap();

    const initialHistory: HistoryOperationMetrics = {
      operation: "initialHistory",
      ms: Number(initialMs.toFixed(2)),
      returnedCount: firstResult.items.length,
      idbTransactions: initialCounts.idbTransactions,
      idbRequests: initialCounts.idbRequests,
      idbReadRows: Object.values(initialCounts.idbRowsByStore).reduce((a, b) => a + b, 0),
      idbRowsByStore: initialCounts.idbRowsByStore,
      decryptCalls: initialCounts.decryptCalls,
      jsHeapUsedBytes: initialHeap,
    };

    // 2. Load more history
    let loadMoreHistory: HistoryOperationMetrics | null = null;
    if (firstResult.nextCursor) {
      probe.start();
      const t1 = performance.now();
      const secondResult = await historyActions.history(baseItem.id, {
        limit: pageSize,
        cursor: firstResult.nextCursor,
      });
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

    // 4. Steady-state LocalStore.save() (20 samples after counter is initialized)
    const saveSamples = 20;
    const saveTimes: number[] = [];
    let totalSaveTx = 0;
    let totalSaveReq = 0;
    let totalSaveReadRows = 0;
    for (let i = 0; i < saveSamples; i++) {
      const nextEncrypted = await encryptItem(key, vault.id, 1, baseItem.id, {
        ...basePayload,
        title: `Benchmark Save ${i}`,
      });
      probe.start();
      const ts = performance.now();
      await store.save(nextEncrypted);
      const elapsed = performance.now() - ts;
      const c = probe.stop();
      saveTimes.push(elapsed);
      totalSaveTx += c.idbTransactions;
      totalSaveReq += c.idbRequests;
      totalSaveReadRows += Object.values(c.idbRowsByStore).reduce((a, b) => a + b, 0);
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

    // 5. Direct comparison of localOrder allocation strategies
    const localOrderCandidates = await benchmarkLocalOrderCandidates(revisions);

    return {
      revisions,
      pageSize,
      initialHistory,
      loadMoreHistory,
      upgradeV2ToV3,
      firstSaveAfterUpgrade,
      firstSaveRemoteOnlyAfterUpgrade,
      firstSaveAfterRemoteApply,
      saveRevision,
      localOrderCandidates,
    };
  } finally {
    await store.delete();
  }
}

window.runLocalRevisionsBench = runLocalRevisionsBench;
