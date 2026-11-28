import * as Y from "../../apps/web/node_modules/yjs";
import { VaultAccount } from "@/application/account/vault-account.client";
import { VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { VaultDevices } from "@/application/devices/vault-devices.client";
import { VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { loadPage, snapshotPage } from "@/application/pages/page-crdt.client";
import { VaultHistory } from "@/application/pages/vault-history.client";
import { VaultPages } from "@/application/pages/vault-pages.client";
import { VaultReading } from "@/application/pages/vault-reading.client";
import { VaultSync } from "@/application/sync/vault-sync.client";
import { encryptPage } from "@/application/sync/vault-stream.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { VaultCore } from "@/application/vault-core.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import { createItem, pageMetadata, type Item } from "../../packages/core/src/index";
import {
  encryptItem,
  encryptPageMetadata,
  generateRecoveryKey,
  newWorkspace,
  setupVault,
  unlockWorkspaces,
} from "../../packages/crypto/src/index";
import {
  navigationEvent,
  requireValue,
  type EncryptedItem,
  type SyncEvent,
} from "../../packages/shared/src/index";
import { deleteAllAccountStores, registerAccount } from "../../packages/storage/src/index";
import * as v from "valibot";

export interface OperationMetrics {
  operation: string;
  ms: number;
  idbTransactions: number;
  idbRowsTotal: number;
  idbRowsByStore: Record<string, number>;
  decryptCalls: number;
  livePageDocuments: number;
  peakPageDocuments: number;
  undestroyedYDocs: number;
  displayedItems: number;
  jsHeapUsedBytes: number | null;
}

export interface ScaleReport {
  personalPages: number;
  sharedPages: number;
  operations: OperationMetrics[];
}

declare global {
  interface Window {
    gc?: () => void;
    __veyloHeapBytes?: () => Promise<number>;
    runLocalRefreshBench?: (
      personalPages: number,
      sharedPages: number,
    ) => Promise<ScaleReport>;
  }
}

interface ProbeCounters {
  idbTransactions: number;
  idbRowsByStore: Record<string, number>;
  decryptCalls: number;
}

function createProbe() {
  const counters: ProbeCounters = {
    idbTransactions: 0,
    idbRowsByStore: {},
    decryptCalls: 0,
  };
  let active = false;
  const seenDocs = new Set<Y.Doc>();

  const addRows = (storeName: string, count: number) => {
    if (!active || count <= 0) return;
    counters.idbRowsByStore[storeName] = (counters.idbRowsByStore[storeName] ?? 0) + count;
  };

  const origTx = IDBDatabase.prototype.transaction;
  IDBDatabase.prototype.transaction = function (this: IDBDatabase, ...args) {
    if (active && this.name.startsWith("veylo-account-")) {
      counters.idbTransactions++;
    }
    return Reflect.apply(origTx, this, args) as IDBTransaction;
  };

  const wrapTarget = (proto: { get: unknown; getAll: unknown; openCursor: unknown; openKeyCursor: unknown }) => {
    const origGet = proto.get as (this: IDBObjectStore | IDBIndex, ...args: unknown[]) => IDBRequest;
    proto.get = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
      const req = origGet.apply(this, args);
      if (active) {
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

    for (const method of ["openCursor", "openKeyCursor"] as const) {
      const origCursor = proto[method] as (
        this: IDBObjectStore | IDBIndex,
        ...args: unknown[]
      ) => IDBRequest;
      proto[method] = function (this: IDBObjectStore | IDBIndex, ...args: unknown[]) {
        const req = origCursor.apply(this, args);
        if (active) {
          const storeName = "objectStore" in this ? this.objectStore.name : this.name;
          req.addEventListener("success", () => {
            if (req.result !== null) addRows(storeName, 1);
          });
        }
        return req;
      };
    }
  };

  wrapTarget(IDBObjectStore.prototype);
  wrapTarget(IDBIndex.prototype);

  const origDecrypt = SubtleCrypto.prototype.decrypt;
  SubtleCrypto.prototype.decrypt = async function (this: SubtleCrypto, ...args) {
    if (active) counters.decryptCalls++;
    return origDecrypt.apply(this, args);
  };

  const origGetMap = Y.Doc.prototype.getMap;
  Y.Doc.prototype.getMap = function <T = unknown>(this: Y.Doc, name?: string) {
    seenDocs.add(this);
    return origGetMap.call(this, name) as Y.Map<T>;
  };

  return {
    reset() {
      counters.idbTransactions = 0;
      counters.idbRowsByStore = {};
      counters.decryptCalls = 0;
    },
    start() {
      this.reset();
      active = true;
    },
    stop() {
      active = false;
      return {
        idbTransactions: counters.idbTransactions,
        idbRowsByStore: { ...counters.idbRowsByStore },
        idbRowsTotal: Object.values(counters.idbRowsByStore).reduce((a, b) => a + b, 0),
        decryptCalls: counters.decryptCalls,
      };
    },
    undestroyedDocs() {
      let count = 0;
      for (const doc of seenDocs) {
        if (!doc.isDestroyed) count++;
        else seenDocs.delete(doc);
      }
      return count;
    },
  };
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

async function heapBytes() {
  window.gc?.();
  if (window.__veyloHeapBytes) return window.__veyloHeapBytes();
  const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return mem ? mem.usedJSHeapSize : null;
}

async function seedVaultPages(
  vaultId: string,
  key: CryptoKey,
  count: number,
  prefix: string,
) {
  const baseBlocks = [{ type: "paragraph", content: `${prefix} body content for search` }];
  const items: { id: string; item: EncryptedItem; version: number; localOrder: number }[] = [];
  const plain: Item[] = [];
  for (let i = 0; i < count; i++) {
    const item: Item = {
      ...createItem(),
      title: `${prefix} ${i}`,
      order: i,
      blocks: baseBlocks,
    };
    const doc = loadPage(item, item.id);
    const payload = snapshotPage(doc);
    doc.doc.destroy();
    const encrypted = await encryptItem(key, vaultId, 1, item.id, payload);
    items.push({ id: item.id, item: encrypted, version: 1, localOrder: 0 });
    plain.push(item);
  }
  return { items, plain };
}

const probe = createProbe();

window.runLocalRefreshBench = async (personalPages: number, sharedPages: number) => {
  localStorage.clear();
  await deleteAllAccountStores();
  useVault.setState(useVault.getInitialState(), true);

  const initial = await setupVault(generateRecoveryKey());
  initial.vakBytes.fill(0);
  const personalVaultId = requireValue(initial.bundle.vaults[0]).id;
  const shared = await newWorkspace(initial.bundle, initial.keys, "Shared Bench");
  await unlockWorkspaces(initial.keys, initial.bundle, [shared]);
  const personalKey = requireValue(initial.keys.get(personalVaultId));
  const sharedKey = requireValue(initial.keys.get(shared.id));

  const { runtime, actions } = buildActions();
  const store = await runtime.openStore(initial.bundle.id);
  registerAccount(initial.bundle.id, "cloud", true);
  await store.meta.bulkPut([
    { key: "bundle", value: initial.bundle },
    { key: "keyVersion", value: 1 },
    { key: "workspaces", value: [{ id: personalVaultId, ownerId: initial.bundle.id, metadata: null }, shared] },
    { key: "cursor", value: personalPages },
    { key: `cursor:${shared.id}`, value: sharedPages },
  ]);

  const personalSeed = await seedVaultPages(personalVaultId, personalKey, personalPages, "Personal");
  const sharedSeed = await seedVaultPages(shared.id, sharedKey, sharedPages, "Shared");

  // Batch put to avoid giant single transaction overhead during setup
  for (let i = 0; i < personalSeed.items.length; i += 500) {
    await store.items.bulkPut(personalSeed.items.slice(i, i + 500));
  }
  for (let i = 0; i < sharedSeed.items.length; i += 500) {
    await store.items.bulkPut(sharedSeed.items.slice(i, i + 500));
  }

  const measureOp = async (operation: string, fn: () => Promise<void>): Promise<OperationMetrics> => {
    let peak = runtime.pageDocuments.size;
    const interval = setInterval(() => {
      if (runtime.pageDocuments.size > peak) peak = runtime.pageDocuments.size;
    }, 5);
    probe.start();
    const start = performance.now();
    try {
      await fn();
    } finally {
      clearInterval(interval);
    }
    const ms = performance.now() - start;
    const stats = probe.stop();
    if (runtime.pageDocuments.size > peak) peak = runtime.pageDocuments.size;
    return {
      operation,
      ms,
      ...stats,
      livePageDocuments: runtime.pageDocuments.size,
      peakPageDocuments: peak,
      undestroyedYDocs: probe.undestroyedDocs(),
      displayedItems: useVault.getState().items.length,
      jsHeapUsedBytes: await heapBytes(),
    };
  };

  const operations: OperationMetrics[] = [];

  // 1. unlockFullRefresh
  operations.push(
    await measureOp("unlockFullRefresh", async () => {
      await actions.openVault(initial.recoveryKey);
    }),
  );

  // 2. switchToSmallVault
  operations.push(
    await measureOp("switchToSmallVault", async () => {
      await actions.switchWorkspace(shared.id);
    }),
  );

  // Switch back to personal vault before single-page sync test
  await actions.switchWorkspace(personalVaultId);

  // 3. singlePageSyncRefresh: 1 local update + 1 remote sync event pull
  const targetPage = requireValue(personalSeed.plain[1]);
  const remoteUpdatedItem: Item = { ...targetPage, title: "Personal 1 remote updated" };
  const remoteEncrypted = await encryptPage(
    personalKey,
    { id: targetPage.id, vaultId: personalVaultId, keyVersion: 1, deleted: false },
    remoteUpdatedItem,
  );
  const remoteEvent: SyncEvent = {
    item: remoteEncrypted,
    mutationId: remoteEncrypted.revisionId,
    version: 2,
    cursor: personalPages + 1,
  };
  let pulled = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url, location.origin).pathname;
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces")
      return Response.json([{ id: personalVaultId, ownerId: initial.bundle.id, metadata: null }, shared]);
    if (path.startsWith("/api/sync")) {
      const events = pulled ? [] : [remoteEvent];
      pulled = true;
      return Response.json({ events, cursor: personalPages + 1, more: false });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  useVault.setState({
    session: { userId: initial.bundle.id, deviceId: crypto.randomUUID(), approved: true },
  });
  Object.defineProperty(navigator, "onLine", { value: true, configurable: true });

  operations.push(
    await measureOp("singlePageSyncRefresh", async () => {
      await actions.syncNow();
    }),
  );
  Reflect.deleteProperty(navigator, "onLine");
  globalThis.fetch = origFetch;
  useVault.setState({ session: null });

  // 4. openSequentialPages: select and load 20 distinct pages
  operations.push(
    await measureOp("openSequentialPages", async () => {
      const ensure = (actions as unknown as { ensurePageDocument?: (id: string) => Promise<unknown> })
        .ensurePageDocument;
      for (let i = 0; i < Math.min(20, personalSeed.plain.length); i++) {
        const id = requireValue(personalSeed.plain[i]).id;
        useVault.setState({ selected: id });
        if (ensure) {
          await ensure(id);
        } else {
          actions.pageDocument(id);
        }
      }
    }),
  );

  // 5. selectiveNavSingleUpdate: seed N navigation:* ahead entries in meta, apply 1 update & refresh
  const navEntries: { key: string; value: unknown }[] = [];
  for (let i = 0; i < personalPages; i++) {
    const pageId = crypto.randomUUID();
    const meta = v.parse(pageMetadata, {
      ...createItem(),
      id: pageId,
      title: `Nav Only ${i}`,
      order: i,
    });
    const nav = await encryptPageMetadata(
      personalKey,
      { id: pageId, vaultId: personalVaultId, keyVersion: 1, deleted: false },
      meta,
    );
    const ev = navigationEvent({
      cursor: i + 1,
      version: 1,
      mutationId: crypto.randomUUID(),
      item: {
        id: pageId,
        vaultId: personalVaultId,
        revisionId: crypto.randomUUID(),
        cryptoVersion: 1,
        keyVersion: 1,
        updatedAt: Date.now(),
        deleted: false,
        navigation: nav,
        wrappedKey: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
        content: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
      },
    });
    navEntries.push({ key: `navigation:${personalVaultId}:${pageId}`, value: ev });
  }
  for (let i = 0; i < navEntries.length; i += 500) {
    await store.meta.bulkPut(navEntries.slice(i, i + 500));
  }
  // Warm initial refresh so navigation cache (if any) is populated
  await actions.refresh();

  // Now update 1 navigation entry and refresh
  const updatedNavId = requireValue(personalSeed.plain[2]).id;
  const updatedNavMeta = v.parse(pageMetadata, {
    ...requireValue(personalSeed.plain[2]),
    title: "Nav Updated Single",
  });
  const updatedNavEnc = await encryptPageMetadata(
    personalKey,
    { id: updatedNavId, vaultId: personalVaultId, keyVersion: 1, deleted: false },
    updatedNavMeta,
  );
  await store.meta.put({
    key: `navigation:${personalVaultId}:${updatedNavId}`,
    value: navigationEvent({
      cursor: personalPages + 10,
      version: 2,
      mutationId: crypto.randomUUID(),
      item: {
        id: updatedNavId,
        vaultId: personalVaultId,
        revisionId: crypto.randomUUID(),
        cryptoVersion: 1,
        keyVersion: 1,
        updatedAt: Date.now(),
        deleted: false,
        navigation: updatedNavEnc,
        wrappedKey: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
        content: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
      },
    }),
  });

  operations.push(
    await measureOp("selectiveNavSingleUpdate", async () => {
      const refreshFn = actions.refresh as (opts?: { ids?: Iterable<string> }) => Promise<void>;
      await refreshFn({ ids: [updatedNavId] });
    }),
  );

  await actions.lockVault();
  runtime.closeStore();
  runtime.lockChannel?.close();
  await deleteAllAccountStores();

  return { personalPages, sharedPages, operations };
};
