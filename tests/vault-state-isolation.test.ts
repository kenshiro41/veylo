import { assert, expect, it, vi } from "vite-plus/test";
import { VaultAccount } from "@/application/account/vault-account.client";
import { VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { sealRuntimeVak } from "@/application/devices/device-identity.client";
import { VaultDevices } from "@/application/devices/vault-devices.client";
import { VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import {
  initPostHogErrorTracking,
  resetPostHogErrorTracking,
} from "@/application/observability/error-tracking.client";
import { readDisplayedBase } from "@/application/pages/page-documents.client";
import { VaultHistory } from "@/application/pages/vault-history.client";
import { VaultPages } from "@/application/pages/vault-pages.client";
import { VaultReading } from "@/application/pages/vault-reading.client";
import { VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { DEVICE_REVOKED_NOTICE, VaultCore } from "@/application/vault-core.client";
import { VaultRuntime } from "@/application/vault-state.client";
import {
  add,
  attachmentUrl,
  checkApproval,
  conflicts,
  history,
  lockVault,
  openVault,
  pageDocument,
  save,
  updatePage,
  uploadAttachment,
  useVault,
} from "@/application/vault.client";
import { VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import { api, ApiError } from "../packages/api-client/src/index";
import { createItem } from "../packages/core/src/index";
import { encryptItem, newWorkspace, setupSyncedVault } from "../packages/crypto/src/index";
import { registerAccount } from "../packages/storage/src/index";
import { requestPath } from "./fixtures/http";
import { requireValue } from "./fixtures/required";
import { testSession } from "./fixtures/session";
import { currentDb, initial, registerFixtureHooks } from "./vault.fixture";

registerFixtureHooks();

function buildAccountGroup(
  runtime: VaultRuntime,
  workspaces: VaultWorkspaces,
  getActions: () => VaultActions,
) {
  const lifecycle = new VaultLifecycle(runtime, getActions);
  const account = new VaultAccount(runtime, getActions);
  const devices = new VaultDevices(runtime, getActions);
  return {
    initialize: lifecycle.initialize,
    isOfflineOrUnauthenticated: lifecycle.isOfflineOrUnauthenticated,
    initializeVault: lifecycle.initializeVault,
    createLocalVault: lifecycle.createLocalVault,
    createSyncedVault: lifecycle.createSyncedVault,
    openVault: lifecycle.openVault,
    openWithAccessKey: lifecycle.openWithAccessKey,
    lockVault: lifecycle.lockVault,
    openLocalAccount: lifecycle.openLocalAccount,
    closeLocalAccount: lifecycle.closeLocalAccount,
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
    rotateWorkspaceKeys: workspaces.rotateWorkspaceKeys,
    removeWorkspaceMembers: workspaces.removeWorkspaceMembers,
    leaveWorkspace: workspaces.leaveWorkspace,
    joinWorkspace: workspaces.joinWorkspace,
    connect: account.connect,
    approveDevice: devices.approveDevice,
    confirmDeviceApproval: account.confirmDeviceApproval,
    renewDeviceApproval: account.renewDeviceApproval,
    startOobApproval: account.startOobApproval,
    devicePairingCode: devices.devicePairingCode,
    pinPeerDevice: devices.pinPeerDevice,
    rejectDevice: devices.rejectDevice,
    revokeDevice: devices.revokeDevice,
    recoverDevice: devices.recoverDevice,
    registerRecoveryKey: devices.registerRecoveryKey,
    migrateToPasskey: account.migrateToPasskey,
    migrateLegacyLocalVault: account.migrateLegacyLocalVault,
    addPasskey: account.addPasskey,
    updateAccountDisplayName: account.updateAccountDisplayName,
    listLocalPasskeys: account.listLocalPasskeys,
    revokePasskey: account.revokePasskey,
    clearPendingPasskey: account.clearPendingPasskey,
    refreshSession: account.refreshSession,
    saveKeyBundle: account.saveKeyBundle,
    pendingKeys: account.pendingKeys,
    connectKeys: account.connectKeys,
    handleRemoteKeysUpdated: account.handleRemoteKeysUpdated,
    checkApproval: account.checkApproval,
    handlePendingApprovalOutcome: account.handlePendingApprovalOutcome,
    verifyMaster: account.verifyMaster,
    requireKeyChangeCloud: account.requireKeyChangeCloud,
    backup: account.backup,
    restore: account.restore,
    unlockWithPasskey: account.unlockWithPasskey,
    disconnect: account.disconnect,
    logout: account.logout,
    handleRemoteLogoutStart: account.handleRemoteLogoutStart,
    handleRemoteLogout: account.handleRemoteLogout,
    deleteLocalData: account.deleteLocalData,
    handleRemoteDeleteLocal: account.handleRemoteDeleteLocal,
    lockRevokedDevice: account.lockRevokedDevice,
    clearCloudSession: account.clearCloudSession,
  };
}

function buildContentGroup(runtime: VaultRuntime, getActions: () => VaultActions) {
  const reading = new VaultReading(runtime, getActions);
  const pages = new VaultPages(runtime, getActions);
  const sync = new VaultSync(runtime, getActions);
  const historyMod = new VaultHistory(runtime, getActions);
  const attachments = new VaultAttachments(runtime, getActions);
  const core = new VaultCore(runtime, getActions);
  return {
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
    restoreRevision: pages.restoreRevision,
    updatePage: pages.updatePage,
    saveEditorBody: pages.saveEditorBody,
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
    history: historyMod.history,
    conflicts: historyMod.conflicts,
    encryptConflictChoice: historyMod.encryptConflictChoice,
    commitConflict: historyMod.commitConflict,
    resolveStoredConflict: historyMod.resolveStoredConflict,
    resolve: historyMod.resolve,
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
    runLifecycleTransition: core.runLifecycleTransition,
    runTeardown: core.runTeardown,
    acquireEditor: core.acquireEditor,
    holdsEditorLock: core.holdsEditorLock,
    retainEditor: core.retainEditor,
    releaseEditor: core.releaseEditor,
    personalVault: core.personalVault,
    notesVault: core.notesVault,
    pendingCount: core.pendingCount,
    conflictCount: core.conflictCount,
    report: core.report,
    errorMessage: core.errorMessage,
  };
}

function buildIsolatedActions() {
  const runtime = new VaultRuntime();
  if (runtime.lockChannel) {
    vi.spyOn(runtime.lockChannel, "postMessage").mockImplementation(() => {});
  }
  let actions!: VaultActions;
  const getActions = () => actions;
  const workspaces = new VaultWorkspaces(runtime, getActions);
  actions = {
    ...buildAccountGroup(runtime, workspaces, getActions),
    ...buildContentGroup(runtime, getActions),
  };
  const cleanup = async () => {
    await actions.lockVault(false, false);
    runtime.closeStore();
    runtime.lockChannel?.close();
  };
  return { runtime, actions, workspaces, cleanup };
}

it("rejects a delayed key publication after IndexedDB has a newer version", async () => {
  const { runtime, actions, cleanup } = buildIsolatedActions();
  const store = await runtime.openStore(initial.bundle.id);
  try {
    await store.meta.bulkPut([
      { key: "bundle", value: initial.bundle },
      { key: "keyVersion", value: 2 },
    ]);
    await expect(actions.saveKeyBundle(store, initial.bundle, { version: 1 })).rejects.toThrow(
      "巻き戻し",
    );
    expect((await store.meta.get("keyVersion"))?.value).toBe(2);
  } finally {
    await cleanup();
  }
});

it("rejects an approved session when the open store contains another account's bundle", async () => {
  const { runtime, actions, cleanup } = buildIsolatedActions();
  const store = await runtime.openStore(initial.bundle.id);
  const session = testSession();
  const otherBundle = { ...initial.bundle, id: crypto.randomUUID() };
  try {
    await store.meta.put({ key: "bundle", value: otherBundle });
    vi.stubGlobal("fetch", async () => Response.json(session));
    await expect(actions.refreshSession()).rejects.toThrow("保管庫のアカウント識別子");
    expect(useVault.getState().session).toBeNull();
    expect(await store.meta.get("userId")).toBeUndefined();
  } finally {
    await cleanup();
  }
});

it("keeps a deleted CRDT page out of the displayed history projection", async () => {
  const { runtime, cleanup } = buildIsolatedActions();
  await runtime.openStore(initial.bundle.id);
  try {
    runtime.crdt = await import("@/application/pages/page-crdt.client");
    const item = { ...createItem(), title: "Deleted page" };
    const page = runtime.crdt.loadPage(item, crypto.randomUUID(), true);
    runtime.pageDocuments.set(item.id, page);
    expect(readDisplayedBase(runtime, item.id)).toBeUndefined();
  } finally {
    await cleanup();
  }
});

it("destroys runtime keys, sealedVak, Y.Docs, Blob URLs, and TanStack Store plaintext on lock", async () => {
  await lockVault();
  const recovery = initial.recoveryKey;
  const synced = await setupSyncedVault(recovery);
  const { runtime, actions, cleanup } = buildIsolatedActions();
  const store = await runtime.openStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: synced.bundle });
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
  try {
    await actions.openWithAccessKey(synced.vakBytes);
    synced.vakBytes.fill(0);
    const item = { ...createItem(), title: "Secret page" };
    await actions.save(item);
    const docDestroySpy = vi.spyOn(actions.pageDocument(item.id).doc, "destroy");
    const ref = await actions.uploadAttachment(new File(["secret payload"], "secret.txt"), item);
    const url = await actions.attachmentUrl(ref);
    runtime.pendingPasskey = {
      deadline: performance.now() + 300_000,
      session: testSession(),
      epoch: runtime.lockGeneration,
      timer: setTimeout(() => {}, 60_000),
    };
    useVault.setState({ conflicts: 2 });
    expect(runtime.keys.size).toBeGreaterThan(0);
    expect(runtime.sealedVak).toBeDefined();
    expect(runtime.pageDocuments.size).toBe(1);
    expect(runtime.attachmentUrls.has(url)).toBe(true);

    const previewUrl = await actions.attachmentUrl(ref);
    expect(runtime.attachmentUrls.has(previewUrl)).toBe(true);
    runtime.releaseAttachmentUrl(previewUrl);
    runtime.releaseAttachmentUrl(previewUrl);
    expect(runtime.attachmentUrls.has(previewUrl)).toBe(false);
    expect(runtime.attachmentUrls.has(url)).toBe(true);
    expect(revokeSpy.mock.calls.filter(([released]) => released === previewUrl)).toHaveLength(1);
    await expect(fetch(previewUrl)).rejects.toBeInstanceOf(TypeError);

    await actions.lockVault();
    expect(runtime.keys.size).toBe(0);
    expect(runtime.sealedVak).toBeUndefined();
    expect(runtime.pendingPasskey).toBeUndefined();
    expect(runtime.pageDocuments.size).toBe(0);
    expect(runtime.attachmentUrls.size).toBe(0);
    expect(runtime.dirtyPages.size).toBe(0);
    expect(runtime.socket).toBeUndefined();
    expect(runtime.stopWatching).toBeUndefined();
    expect(runtime.deviceSocket).toBeUndefined();
    expect(runtime.stopWatchingDevices).toBeUndefined();
    expect(docDestroySpy).toHaveBeenCalled();
    expect(revokeSpy).toHaveBeenCalledWith(url);
    await expect(fetch(url)).rejects.toBeInstanceOf(TypeError);
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      items: [],
      workspaces: [],
      selected: null,
      workspaceId: null,
      unsaved: 0,
      saveFailed: false,
      conflicts: 0,
    });
    expect(useVault.getState().uncachedPages.size).toBe(0);
    expect(() => actions.pageDocument(item.id)).toThrow();
  } finally {
    await cleanup();
  }
});

it("blocks post-lock access to decrypted history, conflicts, saves, and attachments", async () => {
  const item = { ...createItem(), title: "Locked item" };
  await save(item);
  const stored = requireValue(await currentDb().items.get(item.id)).item;
  await currentDb().conflicts.put({ id: item.id, local: stored, remote: stored, version: 2 });
  const ref = await uploadAttachment(new File(["private"], "a.txt"), item);
  await lockVault();
  expect(() => pageDocument(item.id)).toThrow();
  await expect(history(item.id)).rejects.toThrow("鍵の更新");
  await expect(conflicts()).rejects.toThrow("保管庫はロックされています");
  await expect(save(item)).rejects.toThrow("ロック");
  await expect(updatePage(item.id, { title: "Tamper" })).rejects.toThrow("ロック");
  await expect(attachmentUrl(ref)).rejects.toThrow("ロック");
});

it("clears sealedVak on failed restore and clears uncommitted keys on interrupted loadWorkspaces", async () => {
  await lockVault();
  const { runtime, actions, workspaces, cleanup } = buildIsolatedActions();
  try {
    const store = await runtime.openStore(initial.bundle.id);
    registerAccount(initial.bundle.id, "local", true);
    await store.meta.put({ key: "bundle", value: initial.bundle });
    await actions.openVault(initial.recoveryKey);
    const item = createItem();
    await actions.save(item);
    const { text } = await actions.backup(initial.recoveryKey);
    const synced = await setupSyncedVault(initial.recoveryKey);
    await actions.lockVault();
    runtime.sealedVak = await sealRuntimeVak(synced.vakBytes, 1);
    synced.vakBytes.fill(0);
    vi.spyOn(actions, "loadWorkspaces").mockRejectedValueOnce(new Error("boom"));
    await expect(actions.restore(text, initial.recoveryKey)).rejects.toThrow("boom");
    expect(runtime.keys.size).toBe(0);
    expect(runtime.sealedVak).toBeUndefined();

    const shared = await newWorkspace(initial.bundle, initial.keys, "Shared");
    await store.meta.put({ key: "workspaces", value: [shared] });
    await actions.openVault(initial.recoveryKey);
    const clearSpy = vi.spyOn(Map.prototype, "clear");
    vi.spyOn(workspaces, "workspaceState").mockImplementationOnce(async (_b, currentKeys) => {
      currentKeys.set("temp", requireValue(initial.keys.get(initial.bundle.vaults[0].id)));
      await actions.lockVault();
      return { workspaces: [], workspaceId: initial.bundle.vaults[0].id };
    });
    await actions.loadWorkspaces(false);
    expect(clearSpy).toHaveBeenCalled();
    expect(runtime.keys.size).toBe(0);
  } finally {
    await cleanup();
  }
});

it("zeroes decrypted attachment plaintext bytes even when locked mid-decryption", async () => {
  const item = createItem();
  const ref = await uploadAttachment(new File(["sensitive bytes"], "secret.bin"), item);
  const getPlaintextBuffer = captureSecondDecryptAndLock();
  await expect(attachmentUrl(ref)).rejects.toThrow("ロック");
  const plaintextBuffer = getPlaintextBuffer();
  assert(plaintextBuffer, "Expected second decrypt buffer to be captured");
  expect(Array.from(new Uint8Array(plaintextBuffer))).toEqual(
    Array.from({ length: plaintextBuffer.byteLength }, () => 0),
  );
});

it("prevents stale refreshSession responses from resurrecting a cleared cloud session", async () => {
  const { actions, cleanup } = buildIsolatedActions();
  try {
    const meResponse = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => meResponse.promise),
    );
    const refreshing = actions.refreshSession();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    actions.clearCloudSession();
    meResponse.resolve(
      Response.json({
        userId: initial.bundle.id,
        deviceId: crypto.randomUUID(),
        approved: true,
      }),
    );
    await refreshing;
    expect(useVault.getState().session).toBeNull();
  } finally {
    await cleanup();
  }
});

it("keeps Account A local data and outbox intact when a foreign account is rejected", async () => {
  const itemA = { ...createItem(), title: "Only Account A" };
  let activeUser = initial.bundle.id;
  vi.stubGlobal(
    "fetch",
    createActiveUserSessionFetch(() => activeUser),
  );
  expect(await checkApproval()).toBe(true);
  await save(itemA);
  activeUser = crypto.randomUUID();
  await expect(checkApproval()).rejects.toThrow("別のアカウント");
  expect(useVault.getState().session).toBeNull();
  expect(await currentDb().queue.count()).toBe(1);
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items).toEqual([itemA]);
});

it("persists offline edits across lock and offline unlock", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  const item = { ...createItem(), title: "Offline Note" };
  await save(item);
  await updatePage(item.id, { blocks: [{ type: "paragraph", content: "Offline draft" }] });
  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items[0]).toMatchObject({
    title: "Offline Note",
    blocks: [{ content: "Offline draft" }],
  });
  expect(await currentDb().queue.count()).toBe(1);
});

it("selects a newly added page immediately so rapid edits do not overwrite the previous page", async () => {
  const first = { ...createItem(), title: "First Page" };
  await save(first);
  useVault.setState({ selected: first.id });

  const adding = add();
  const createdId = requireValue(useVault.getState().selected);
  expect(createdId).not.toBe(first.id);
  expect(() => pageDocument(createdId)).not.toThrow();

  const renaming = updatePage(createdId, { title: "Second Page" });
  await Promise.all([adding, renaming]);

  expect(useVault.getState().items.find((entry) => entry.id === first.id)?.title).toBe(
    "First Page",
  );
  expect(useVault.getState().items.find((entry) => entry.id === createdId)?.title).toBe(
    "Second Page",
  );

  await lockVault();
  await openVault(initial.recoveryKey);
  expect(useVault.getState().items.find((entry) => entry.id === first.id)?.title).toBe(
    "First Page",
  );
  expect(useVault.getState().items.find((entry) => entry.id === createdId)?.title).toBe(
    "Second Page",
  );
});

class MockRevocationSocket extends EventTarget {
  static OPEN = 1;
  static instances: MockRevocationSocket[] = [];
  readyState = 0;
  send = vi.fn();
  constructor(readonly url: URL) {
    super();
    MockRevocationSocket.instances.push(this);
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  message(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code, reason }));
  }
}

async function seedSyncedIsolatedVault() {
  await lockVault();
  const recovery = initial.recoveryKey;
  const synced = await setupSyncedVault(recovery);
  const built = buildIsolatedActions();
  const store = await built.runtime.openStore(synced.bundle.id);
  registerAccount(synced.bundle.id, "cloud", true);
  await store.meta.put({ key: "bundle", value: synced.bundle });
  await store.meta.put({ key: "userId", value: synced.bundle.id });
  await built.actions.openWithAccessKey(synced.vakBytes);
  synced.vakBytes.fill(0);
  useVault.setState({
    session: { ...testSession(true), userId: synced.bundle.id },
    accountId: synced.bundle.id,
  });
  return { ...built, store, bundle: synced.bundle, recovery };
}

it("keeps a dirty live document when a refresh brings an incompatible CRDT base", async () => {
  const { runtime, actions, bundle, cleanup } = await seedSyncedIsolatedVault();
  try {
    const item = createItem();
    await actions.save(item);
    const live = actions.pageDocument(item.id);
    const vault = bundle.vaults[0];
    const remote = await encryptItem(
      requireValue(runtime.keys.get(vault.id)),
      vault.id,
      vault.keyVersion,
      item.id,
      { ...item, title: "Other base" },
    );
    const refresh = actions.refreshPage(
      { id: item.id, item: remote, version: 2, localOrder: 2 },
      runtime.generation,
      runtime.keys,
    );
    actions.markPageDirty(item.id);
    await expect(refresh).rejects.toThrow("未保存の編集");
    expect(actions.pageDocument(item.id)).toBe(live);
    expect(live.doc.isDestroyed).toBe(false);
    expect(useVault.getState().unsaved).toBe(1);
  } finally {
    await cleanup();
  }
});

it("locks vault, destroys keys/Y.Docs/URLs/pendingPasskey/sockets, and preserves offline data on device revocation", async () => {
  MockRevocationSocket.instances = [];
  vi.stubGlobal("WebSocket", MockRevocationSocket);
  const { runtime, actions, recovery, cleanup } = await seedSyncedIsolatedVault();
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL");
  try {
    const item = { ...createItem(), title: "Revoked Secret Page" };
    await actions.save(item);
    const docDestroySpy = vi.spyOn(actions.pageDocument(item.id).doc, "destroy");
    const ref = await actions.uploadAttachment(new File(["secret payload"], "secret.txt"), item);
    const url = await actions.attachmentUrl(ref);
    runtime.pendingPasskey = {
      deadline: performance.now() + 300_000,
      session: testSession(),
      epoch: runtime.lockGeneration,
      timer: setTimeout(() => {}, 60_000),
    };
    actions.watchDevices();
    const deviceWs = requireValue(MockRevocationSocket.instances.at(-1));
    deviceWs.open();
    deviceWs.message({ type: "status", role: "approved", status: "revoked" });

    await vi.waitFor(() =>
      expect(useVault.getState()).toMatchObject({
        phase: "locked",
        approvalNotice: DEVICE_REVOKED_NOTICE,
      }),
    );
    expect(runtime.keys.size).toBe(0);
    expect(runtime.sealedVak).toBeUndefined();
    expect(runtime.pendingPasskey).toBeUndefined();
    expect(runtime.pageDocuments.size).toBe(0);
    expect(runtime.attachmentUrls.size).toBe(0);
    expect(runtime.socket).toBeUndefined();
    expect(runtime.deviceSocket).toBeUndefined();
    expect(docDestroySpy).toHaveBeenCalled();
    expect(revokeSpy).toHaveBeenCalledWith(url);
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      items: [],
      session: null,
      approvalNotice: DEVICE_REVOKED_NOTICE,
      error: "",
    });

    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await actions.openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().items[0]?.title).toBe("Revoked Secret Page");
  } finally {
    await cleanup();
  }
});

it("handles revocation races during in-flight save, sync, unlock, and recovery-key local open without resurrecting plaintext", async () => {
  const { runtime, actions, store, workspaces, bundle, recovery, cleanup } =
    await seedSyncedIsolatedVault();
  try {
    // 1. In-flight save completes cleanly to IndexedDB & outbox before lock finishes.
    const edited = { ...createItem(), title: "Saved Across Revocation" };
    const saving = actions.save(edited);
    const locking = actions.lockRevokedDevice(true);
    await Promise.all([saving, locking]);
    expect(useVault.getState().phase).toBe("locked");
    expect(runtime.keys.size).toBe(0);
    expect(await store.queue.count()).toBe(1);

    // 2. Stale 401 DEVICE_REVOKED after local recovery-key open (session === null) does not re-lock.
    await actions.openVault(recovery);
    expect(useVault.getState().phase).toBe("open");
    expect(useVault.getState().items.some((i) => i.title === "Saved Across Revocation")).toBe(true);
    actions.report(new ApiError(401, { error: "DEVICE_REVOKED" }));
    expect(useVault.getState().phase).toBe("open");
    expect(runtime.keys.size).toBeGreaterThan(0);

    // 3. In-flight syncNow receiving 401 DEVICE_REVOKED locks the vault.
    useVault.setState({ session: { ...testSession(true), userId: bundle.id } });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: "DEVICE_REVOKED" }, { status: 401 })),
    );
    await expect(actions.syncNow()).rejects.toMatchObject({ status: 401 });
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      session: null,
      approvalNotice: DEVICE_REVOKED_NOTICE,
    });
    expect(runtime.keys.size).toBe(0);

    // 4. Revocation mid-unlock aborts activation via lockGeneration without leaving keys open.
    vi.spyOn(workspaces, "workspaceState").mockImplementationOnce(async () => {
      await actions.lockRevokedDevice(true);
      return { workspaces: [], workspaceId: bundle.vaults[0].id };
    });
    await expect(actions.openVault(recovery)).rejects.toThrow("ロック");
    expect(useVault.getState().phase).toBe("locked");
    expect(runtime.keys.size).toBe(0);
  } finally {
    await cleanup();
  }
});

it("keeps unlocked vault open on normal 401 SESSION_EXPIRED and handles BroadcastChannel device-revoked", async () => {
  const { runtime, actions, bundle, cleanup } = await seedSyncedIsolatedVault();
  try {
    const fetch = vi.fn(async () => Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    actions.report(new ApiError(401, { error: "SESSION_EXPIRED" }));
    await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
    expect(fetch).toHaveBeenCalledOnce();
    expect(useVault.getState().phase).toBe("open");
    expect(runtime.keys.size).toBeGreaterThan(0);

    useVault.setState({ session: { ...testSession(true), userId: bundle.id } });
    const postSpy = vi.spyOn(requireValue(runtime.lockChannel), "postMessage");
    await actions.lockRevokedDevice(false);
    expect(postSpy).not.toHaveBeenCalled();
    expect(useVault.getState()).toMatchObject({
      phase: "locked",
      session: null,
      approvalNotice: DEVICE_REVOKED_NOTICE,
    });

    await actions.openVault(initial.recoveryKey);
    useVault.setState({ session: { ...testSession(true), userId: bundle.id } });
    await actions.lockRevokedDevice(true);
    expect(postSpy).toHaveBeenCalledWith("device-revoked");
  } finally {
    await cleanup();
  }

  // Verify the global vault.client.ts BroadcastChannel listener locks on "device-revoked"
  await openVault(initial.recoveryKey);
  expect(useVault.getState().phase).toBe("open");
  const siblingChannel = new BroadcastChannel("veylo-vault");
  const tellPeer = siblingChannel.postMessage.bind(siblingChannel);
  try {
    tellPeer("device-revoked");
    await vi.waitFor(() =>
      expect(useVault.getState()).toMatchObject({
        phase: "locked",
        approvalNotice: DEVICE_REVOKED_NOTICE,
      }),
    );
  } finally {
    siblingChannel.close();
  }
});

it.for([
  [
    "html",
    "<html><body>401 Unauthorized</body></html>",
    "<html><body>502 Bad Gateway</body></html>",
    "<html><body>503 Service Unavailable</body></html>",
  ],
  ["empty", "", "", ""],
] as const)(
  "converts %s 401/502/503 responses to ApiError, clears session on 401, and classifies 5xx for PostHog",
  async ([_kind, body401, body502, body503]) => {
    const { actions, bundle, cleanup } = await seedSyncedIsolatedVault();
    const sentPayloads: string[] = [];
    const posthogCleanup = initPostHogErrorTracking({
      production: true,
      apiKey: "phc_valid_project_key_12345",
      dedupeWindowMs: 0,
    });
    try {
      const stubFetch = (status: number, body: string) =>
        vi.stubGlobal("fetch", createPostHogOrHtmlFetch(sentPayloads, status, body));

      useVault.setState({ session: { ...testSession(true), userId: bundle.id } });
      stubFetch(401, body401);
      const err401 = await api.v1.me().catch((e: unknown) => e);
      expect(err401).toBeInstanceOf(ApiError);
      expect(err401).toMatchObject({ status: 401, data: null });
      actions.report(err401);
      await vi.waitFor(() => expect(useVault.getState().session).toBeNull());
      expect(useVault.getState().error).toBe("同期にはパスキーでログインしてください");
      expect(sentPayloads).toHaveLength(0);

      for (const [status, body] of [
        [502, body502],
        [503, body503],
      ] as const) {
        stubFetch(status, body);
        const err = await api.v1.me().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ApiError);
        expect(err).toMatchObject({ status, data: null });
        actions.report(err);
        expect(useVault.getState().error).toBe(`サーバーとの処理に失敗しました (${status})`);
      }

      await vi.waitFor(() => expect(sentPayloads).toHaveLength(2));
      const reported = sentPayloads.map((payload) => JSON.parse(payload) as unknown);
      expect(reported[0]).toMatchObject({
        event: "$exception",
        properties: {
          category: "sync",
          operation: "sync_pull",
          error_code: "SYNC_HTTP_5XX",
          http_status: 502,
          $exception_type: "ApiError",
          $exception_message: "SYNC_HTTP_5XX",
        },
      });
      expect(reported[1]).toMatchObject({
        event: "$exception",
        properties: {
          category: "sync",
          operation: "sync_pull",
          error_code: "SYNC_HTTP_5XX",
          http_status: 503,
          $exception_type: "ApiError",
          $exception_message: "SYNC_HTTP_5XX",
        },
      });
    } finally {
      posthogCleanup();
      resetPostHogErrorTracking();
      await cleanup();
    }
  },
);

it.for(["workspace-load-queued", "workspace-load-mid-encrypt"] as const)(
  "treats movePage interrupted by %s as locked and falls back to personal workspace",
  async (mode) => {
    const { error, sentPayloads, personalId, saveFailed, workspaceId } =
      await runInterruptedMoveCase(mode);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "保管庫はロックされています" });
    expect(saveFailed).toBe(false);
    expect(workspaceId).toBe(personalId);
    expect(sentPayloads).toHaveLength(0);
  },
);

it.for(["account-change", "phase-locked"] as const)(
  "treats movePage interrupted by %s as locked without setting saveFailed or sending PostHog exceptions",
  async (mode) => {
    const { error, sentPayloads, saveFailed } = await runInterruptedMoveCase(mode);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: "保管庫はロックされています" });
    expect(saveFailed).toBe(false);
    expect(sentPayloads).toHaveLength(0);
  },
);

it("sets saveFailed and reports to PostHog when movePage fails within the same open generation", async () => {
  const { actions, store, cleanup } = await seedSyncedIsolatedVault();
  const sentPayloads: string[] = [];
  vi.stubGlobal("fetch", createPostHogCaptureFetch(sentPayloads));
  const posthogCleanup = initPostHogErrorTracking({
    production: true,
    apiKey: "phc_valid_project_key_12345",
    dedupeWindowMs: 0,
  });
  try {
    await actions.add();
    await actions.add();
    const [first, second] = useVault.getState().items;
    vi.spyOn(store, "save").mockRejectedValueOnce(new Error("disk full"));

    await expect(actions.movePage(second.id, first.id, "before")).rejects.toThrow("disk full");
    expect(useVault.getState().saveFailed).toBe(true);
    await vi.waitFor(() => expect(sentPayloads).toHaveLength(1));
    expect(JSON.parse(requireValue(sentPayloads[0]))).toMatchObject({
      event: "$exception",
      properties: {
        category: "indexeddb",
        operation: "idb_save",
        error_code: "IDB_STORAGE_FAILED",
      },
    });
  } finally {
    posthogCleanup();
    resetPostHogErrorTracking();
    await cleanup();
  }
});

it("deletes using the latest hierarchy and edits after loading an uncached child", async () => {
  const { actions, store, cleanup } = await seedSyncedIsolatedVault();
  try {
    const root = createItem();
    const parent = createItem();
    const child = createItem(parent.id);
    const moved = createItem(parent.id);
    for (const item of [root, parent, child, moved]) await actions.save(item);
    useVault.setState({ uncachedPages: new Set([child.id]) });
    await expect(actions.remove(parent)).rejects.toThrow("ページ本文");
    expect(useVault.getState()).toMatchObject({ items: [root, parent, child, moved], unsaved: 0 });
    vi.spyOn(actions, "hydratePages").mockImplementationOnce(async (ids) => {
      expect(ids).toContain(child.id);
      useVault.setState({ uncachedPages: new Set() });
      await actions.updatePage(child.id, { title: "loaded title" });
      await actions.updatePage(parent.id, { parentId: root.id });
      await actions.updatePage(moved.id, { parentId: null });
      await store.queue.clear();
    });
    await actions.remove(parent);
    expect(useVault.getState().items).toEqual([
      root,
      { ...child, title: "loaded title", parentId: root.id },
      { ...moved, parentId: null },
    ]);
    expect((await store.queue.toArray()).map(({ item }) => item.id).toSorted()).toEqual(
      [child.id, parent.id].toSorted(),
    );
  } finally {
    await cleanup();
  }
});

it.for([
  { change: "lock" as const, expectedError: "ロック" },
  { change: "viewer" as const, expectedError: "閲覧のみ" },
])("cancels deletion on $change during hydration", async ({ change, expectedError }) => {
  const { actions, store, runtime, cleanup } = await seedSyncedIsolatedVault();
  try {
    const parent = createItem();
    const child = createItem(parent.id);
    await actions.save(parent);
    await actions.save(child);
    await store.queue.clear();
    vi.spyOn(actions, "hydratePages").mockImplementationOnce(
      createHydrationInterruption(change, runtime),
    );
    await expect(actions.remove(parent)).rejects.toThrow(expectedError);
    expect(useVault.getState()).toMatchObject({ items: [parent, child], unsaved: 0 });
    expect(await store.queue.count()).toBe(0);
  } finally {
    await cleanup();
  }
});

function captureSecondDecryptAndLock() {
  const origDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  let plaintextBuffer: ArrayBuffer | undefined;
  let calls = 0;
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const buffer = await origDecrypt(...args);
    calls++;
    if (calls === 2) {
      plaintextBuffer = buffer;
      await lockVault();
    }
    return buffer;
  });
  return () => plaintextBuffer;
}

function createActiveUserSessionFetch(getUser: () => string) {
  return vi.fn(async (input: string | URL | Request) => {
    const path = requestPath(input);
    if (path === "/api/me") {
      return Response.json({ userId: getUser(), deviceId: crypto.randomUUID(), approved: true });
    }
    if (path === "/api/keys") return Response.json({ bundle: initial.bundle, version: 1 });
    if (path === "/api/workspaces") return Response.json([]);
    if (path === "/api/logout") return Response.json({ ok: true });
    return Response.json({ events: [], cursor: 0, more: false });
  });
}

function resolveFetchUrl(input: string | URL | Request) {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function createPostHogOrHtmlFetch(sentPayloads: string[], status: number, body: string) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = resolveFetchUrl(input);
    if (url.endsWith("/i/v0/e/?ip=0")) {
      if (typeof init?.body === "string") sentPayloads.push(init.body);
      return Response.json({ status: 1 });
    }
    return new Response(body, { status, headers: { "Content-Type": "text/html" } });
  });
}

function createPostHogCaptureFetch(sentPayloads: string[]) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = resolveFetchUrl(input);
    if (url.endsWith("/i/v0/e/?ip=0") && typeof init?.body === "string") {
      sentPayloads.push(init.body);
    }
    return Response.json({ status: 1 });
  });
}

async function runInterruptedMoveCase(
  mode: "workspace-load-queued" | "workspace-load-mid-encrypt" | "account-change" | "phase-locked",
) {
  const { runtime, actions, store, bundle, cleanup } = await seedSyncedIsolatedVault();
  const sentPayloads: string[] = [];
  vi.stubGlobal("fetch", createPostHogCaptureFetch(sentPayloads));
  let posthogCleanup: (() => void) | undefined;
  try {
    useVault.setState({ session: null });
    const shared = await newWorkspace(bundle, runtime.keys, "Shared");
    await store.meta.put({ key: "workspaces", value: [shared] });
    await actions.loadWorkspaces(false);
    await actions.switchWorkspace(shared.id);

    await actions.add();
    await actions.add();
    const [first, second] = useVault.getState().items;
    posthogCleanup = initPostHogErrorTracking({
      production: true,
      apiKey: "phc_valid_project_key_12345",
      dedupeWindowMs: 0,
    });

    let moving: Promise<void>;
    if (mode === "workspace-load-mid-encrypt") {
      let triggered = false;
      const origEncrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
        const buffer = await origEncrypt(...args);
        if (!triggered) {
          triggered = true;
          await actions.loadWorkspaces(true, []);
        }
        return buffer;
      });
      moving = actions.movePage(second.id, first.id, "before");
    } else {
      const priorWrite = Promise.withResolvers<void>();
      runtime.writes = priorWrite.promise;
      moving = actions.movePage(second.id, first.id, "before");
      if (mode === "workspace-load-queued") {
        await actions.loadWorkspaces(true, []);
      } else if (mode === "account-change") {
        runtime.closeStore();
      } else {
        useVault.setState({ phase: "locked" });
      }
      priorWrite.resolve();
    }

    const error = await moving.catch((e: unknown) => e);
    await Promise.resolve();
    actions.report(error);
    await Promise.resolve();
    const { saveFailed, workspaceId } = useVault.getState();
    return { error, sentPayloads, personalId: bundle.vaults[0].id, saveFailed, workspaceId };
  } finally {
    posthogCleanup?.();
    resetPostHogErrorTracking();
    await cleanup();
  }
}

function createHydrationInterruption(
  change: "lock" | "viewer",
  runtime: { lockGeneration: number },
) {
  return async () => {
    if (change === "lock") {
      runtime.lockGeneration++;
    } else {
      useVault.setState((state) => ({
        workspaces: state.workspaces.map((workspace) => ({ ...workspace, role: "viewer" })),
      }));
    }
  };
}
