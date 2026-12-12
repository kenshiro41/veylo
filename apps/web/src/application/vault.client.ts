import { previewWorkspaceRosterChange as previewRosterChange } from "./workspaces/workspace-rotation-roster.client";
import { estimateBackupSize } from "@/application/backup/backup.client";
import {
  listDevicesAndRememberRevocations as listAccountDevices,
  rotationRecipients as getRotationRecipients,
} from "@/application/devices/device-rotation.client";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { runtime } from "@/application/vault-runtime.client";
import { useVault } from "@/application/vault-state.client";
export { useVault, isCloudAccount, isWorkspaceReadOnly } from "@/application/vault-state.client";
export { reauthenticate } from "@/application/account/passkeys.client";
export { generateRecoveryKey } from "@veylo/crypto";
import { VaultAccount } from "@/application/account/vault-account.client";
import { VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { VaultDevices } from "@/application/devices/vault-devices.client";
import { VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { VaultHistory } from "@/application/pages/vault-history.client";
import { VaultPages } from "@/application/pages/vault-pages.client";
import { VaultReading } from "@/application/pages/vault-reading.client";
import { VaultSync } from "@/application/sync/vault-sync.client";
import { VaultCore } from "@/application/vault-core.client";
import { VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
import {
  copyHeldWorkspaceDraftsToPersonal as copyHeldDrafts,
  listHeldWorkspaceDrafts as listHeldDrafts,
  publishHeldWorkspaceDrafts as publishHeldDrafts,
} from "@/application/workspaces/workspace-held-drafts.client";
import {
  currentWorkspaceVerificationCode,
  loadConfirmedWorkspaceCheckpoint,
  verifyWorkspaceMemberCode,
} from "@/application/workspaces/workspace-trust.client";
import { api } from "@veylo/api-client";
import { type Item } from "@veylo/core";
import { requireValue } from "@veylo/shared";
const lifecycleActions = new VaultLifecycle(runtime, () => actions);
const workspacesActions = new VaultWorkspaces(runtime, () => actions);
const readingActions = new VaultReading(runtime, () => actions);
const pagesActions = new VaultPages(runtime, () => actions);
const syncActions = new VaultSync(runtime, () => actions);
const accountActions = new VaultAccount(runtime, () => actions);
const devicesActions = new VaultDevices(runtime, () => actions);
const historyActions = new VaultHistory(runtime, () => actions);
const attachmentsActions = new VaultAttachments(runtime, () => actions);
const coreActions = new VaultCore(runtime, () => actions);
const actions: VaultActions = {
  initialize: lifecycleActions.initialize,
  isOfflineOrUnauthenticated: lifecycleActions.isOfflineOrUnauthenticated,
  initializeVault: lifecycleActions.initializeVault,
  openLocalAccount: lifecycleActions.openLocalAccount,
  closeLocalAccount: lifecycleActions.closeLocalAccount,
  createLocalVault: lifecycleActions.createLocalVault,
  createSyncedVault: lifecycleActions.createSyncedVault,
  openVault: lifecycleActions.openVault,
  openWithAccessKey: lifecycleActions.openWithAccessKey,
  lockVault: lifecycleActions.lockVault,
  rotate: lifecycleActions.rotate,
  cachedWorkspaces: workspacesActions.cachedWorkspaces,
  fetchWorkspaces: workspacesActions.fetchWorkspaces,
  loadWorkspaces: workspacesActions.loadWorkspaces,
  workspaceState: workspacesActions.workspaceState,
  updateWorkspaces: workspacesActions.updateWorkspaces,
  switchWorkspace: workspacesActions.switchWorkspace,
  requireWorkspaceCloud: workspacesActions.requireWorkspaceCloud,
  createWorkspace: workspacesActions.createWorkspace,
  renameWorkspace: workspacesActions.renameWorkspace,
  inviteToWorkspace: workspacesActions.inviteToWorkspace,
  stopSharing: workspacesActions.stopSharing,
  rotateWorkspaceKeys: workspacesActions.rotateWorkspaceKeys,
  removeWorkspaceMembers: workspacesActions.removeWorkspaceMembers,
  leaveWorkspace: workspacesActions.leaveWorkspace,
  joinWorkspace: workspacesActions.joinWorkspace,
  incomingCandidate: readingActions.incomingCandidate,
  assertPageIdentity: readingActions.assertPageIdentity,
  validateCandidatePage: readingActions.validateCandidatePage,
  validateIncomingItem: readingActions.validateIncomingItem,
  assertKnownVaultId: readingActions.assertKnownVaultId,
  assertKnownVault: readingActions.assertKnownVault,
  refreshPage: readingActions.refreshPage,
  evictIdlePageDocuments: readingActions.evictIdlePageDocuments,
  ensurePageDocument: readingActions.ensurePageDocument,
  recordLocalSave: readingActions.recordLocalSave,
  recordLoadedVault: readingActions.recordLoadedVault,
  recordImportedPages: readingActions.recordImportedPages,
  cacheVerifiedNavigation: readingActions.cacheVerifiedNavigation,
  refresh: readingActions.refresh,
  save: pagesActions.save,
  restoreRevision: pagesActions.restoreRevision,
  updatePage: pagesActions.updatePage,
  saveEditorBody: pagesActions.saveEditorBody,
  retryLocalSaves: pagesActions.retryLocalSaves,
  add: pagesActions.add,
  movePage: pagesActions.movePage,
  importNotion: pagesActions.importNotion,
  remove: pagesActions.remove,
  mergeConflictPage: syncActions.mergeConflictPage,
  mergeConflict: syncActions.mergeConflict,
  mergeConflicts: syncActions.mergeConflicts,
  reportSyncFailure: syncActions.reportSyncFailure,
  syncInBackground: syncActions.syncInBackground,
  syncNow: syncActions.syncNow,
  syncHint: syncActions.syncHint,
  syncStatus: syncActions.syncStatus,
  syncSelection: syncActions.syncSelection,
  syncUpdate: syncActions.syncUpdate,
  hydratePages: syncActions.hydratePages,
  syncForBackup: syncActions.syncForBackup,
  hasPendingSync: syncActions.hasPendingSync,
  resetSyncQueue: syncActions.resetSyncQueue,
  pollSync: syncActions.pollSync,
  resumeSync: syncActions.resumeSync,
  shouldSyncAgain: syncActions.shouldSyncAgain,
  syncIteration: syncActions.syncIteration,
  upgradeQueuedItems: syncActions.upgradeQueuedItems,
  uploadPendingAttachment: syncActions.uploadPendingAttachment,
  syncVault: syncActions.syncVault,
  runSync: syncActions.runSync,
  connect: accountActions.connect,
  unlockWithPasskey: accountActions.unlockWithPasskey,
  approveDevice: devicesActions.approveDevice,
  confirmDeviceApproval: accountActions.confirmDeviceApproval,
  renewDeviceApproval: accountActions.renewDeviceApproval,
  startOobApproval: accountActions.startOobApproval,
  devicePairingCode: devicesActions.devicePairingCode,
  pinPeerDevice: devicesActions.pinPeerDevice,
  rejectDevice: devicesActions.rejectDevice,
  revokeDevice: devicesActions.revokeDevice,
  recoverDevice: devicesActions.recoverDevice,
  registerRecoveryKey: devicesActions.registerRecoveryKey,
  migrateToPasskey: accountActions.migrateToPasskey,
  migrateLegacyLocalVault: accountActions.migrateLegacyLocalVault,
  addPasskey: accountActions.addPasskey,
  updateAccountDisplayName: accountActions.updateAccountDisplayName,
  listLocalPasskeys: accountActions.listLocalPasskeys,
  revokePasskey: accountActions.revokePasskey,
  clearPendingPasskey: accountActions.clearPendingPasskey,
  refreshSession: accountActions.refreshSession,
  saveKeyBundle: accountActions.saveKeyBundle,
  pendingKeys: accountActions.pendingKeys,
  connectKeys: accountActions.connectKeys,
  handleRemoteKeysUpdated: accountActions.handleRemoteKeysUpdated,
  checkApproval: accountActions.checkApproval,
  handlePendingApprovalOutcome: accountActions.handlePendingApprovalOutcome,
  verifyMaster: accountActions.verifyMaster,
  requireKeyChangeCloud: accountActions.requireKeyChangeCloud,
  backup: accountActions.backup,
  restore: accountActions.restore,
  disconnect: accountActions.disconnect,
  logout: accountActions.logout,
  handleRemoteLogoutStart: accountActions.handleRemoteLogoutStart,
  handleRemoteLogout: accountActions.handleRemoteLogout,
  deleteLocalData: accountActions.deleteLocalData,
  handleRemoteDeleteLocal: accountActions.handleRemoteDeleteLocal,
  lockRevokedDevice: accountActions.lockRevokedDevice,
  clearCloudSession: accountActions.clearCloudSession,
  history: historyActions.history,
  conflicts: historyActions.conflicts,
  encryptConflictChoice: historyActions.encryptConflictChoice,
  commitConflict: historyActions.commitConflict,
  resolveStoredConflict: historyActions.resolveStoredConflict,
  resolve: historyActions.resolve,
  uploadAttachment: attachmentsActions.uploadAttachment,
  attachmentMimeType: attachmentsActions.attachmentMimeType,
  attachmentUrl: attachmentsActions.attachmentUrl,
  loadAttachment: attachmentsActions.loadAttachment,
  quarantinedAttachments: attachmentsActions.quarantinedAttachments,
  recoverQuarantinedAttachment: attachmentsActions.recoverQuarantinedAttachment,
  discardQuarantinedAttachment: attachmentsActions.discardQuarantinedAttachment,
  assertNotLocked: coreActions.assertNotLocked,
  isOpenGeneration: coreActions.isOpenGeneration,
  assertOpenGeneration: coreActions.assertOpenGeneration,
  markPageDirty: coreActions.markPageDirty,
  savedPage: coreActions.savedPage,
  failedSave: coreActions.failedSave,
  assertSaved: coreActions.assertSaved,
  hasPageDocument: coreActions.hasPageDocument,
  pageDocument: coreActions.pageDocument,
  watchVault: coreActions.watchVault,
  watchDevices: coreActions.watchDevices,
  clearPages: coreActions.clearPages,
  runLifecycleTransition: coreActions.runLifecycleTransition,
  runTeardown: coreActions.runTeardown,
  acquireEditor: coreActions.acquireEditor,
  holdsEditorLock: coreActions.holdsEditorLock,
  retainEditor: coreActions.retainEditor,
  releaseEditor: coreActions.releaseEditor,
  personalVault: coreActions.personalVault,
  notesVault: coreActions.notesVault,
  pendingCount: coreActions.pendingCount,
  conflictCount: coreActions.conflictCount,
  report: coreActions.report,
  errorMessage: coreActions.errorMessage,
};
export function listHeldWorkspaceDrafts() {
  const state = useVault.getState();
  if (state.phase !== "open" || !state.bundle || !runtime.store) return Promise.resolve([]);
  return listHeldDrafts({
    store: runtime.store,
    bundle: state.bundle,
    keys: runtime.keys,
  });
}

async function recoverHeldWorkspaceDrafts<T>(
  workspaceId: string,
  recover: (context: Parameters<typeof copyHeldDrafts>[0]) => Promise<T>,
) {
  const store = runtime.requireStore();
  const epoch = runtime.generation;
  const accountEpoch = runtime.accountGeneration;
  const sessionEpoch = runtime.sessionGeneration;
  const bundle = requireValue(useVault.getState().bundle);
  const assertOpen = () => {
    actions.assertOpenGeneration(epoch);
    if (runtime.accountGeneration !== accountEpoch || runtime.sessionGeneration !== sessionEpoch) {
      throw new Error("クラウドセッションが切り替わりました");
    }
  };
  window.dispatchEvent(new Event("veylo:flush"));
  const write = runtime.writes.then(() => {
    assertOpen();
    return recover({ store, bundle, keys: runtime.keys, workspaceId, assertOpen });
  });
  runtime.writes = write.then(
    () => {
      return;
    },
    () => {
      return;
    },
  );
  const result = await write;
  assertOpen();
  await actions.refresh();
  actions.syncInBackground();
  return result;
}

export const copyHeldWorkspaceDraftsToPersonal = (workspaceId: string) =>
  recoverHeldWorkspaceDrafts(workspaceId, copyHeldDrafts);

export function publishHeldWorkspaceDrafts(workspaceId: string) {
  workspacesActions.requireWorkspaceCloud();
  return recoverHeldWorkspaceDrafts(workspaceId, publishHeldDrafts);
}

export const {
  markPageDirty,
  hasPageDocument,
  ensurePageDocument,
  pageDocument,
  watchVault,
  watchDevices,
  switchWorkspace,
  createWorkspace,
  renameWorkspace,
  inviteToWorkspace,
  stopSharing,
  rotateWorkspaceKeys,
  removeWorkspaceMembers,
  leaveWorkspace,
  joinWorkspace,
  report,
  errorMessage,
  initialize,
  createLocalVault,
  createSyncedVault,
  openVault,
  lockVault,
  save,
  restoreRevision,
  updatePage,
  saveEditorBody,
  retryLocalSaves,
  add,
  movePage,
  importNotion,
  remove,
  syncInBackground,
  syncStatus,
  pollSync,
  resumeSync,
  syncNow,
  connect,
  unlockWithPasskey,
  approveDevice,
  confirmDeviceApproval,
  renewDeviceApproval,
  startOobApproval,
  devicePairingCode,
  pinPeerDevice,
  rejectDevice,
  revokeDevice,
  recoverDevice,
  registerRecoveryKey,
  migrateToPasskey,
  migrateLegacyLocalVault,
  addPasskey,
  updateAccountDisplayName,
  listLocalPasskeys,
  revokePasskey,
  connectKeys,
  checkApproval,
  verifyMaster,
  backup,
  restore,
  history,
  conflicts,
  resolve,
  uploadAttachment,
  attachmentUrl,
  quarantinedAttachments,
  recoverQuarantinedAttachment,
  discardQuarantinedAttachment,
  rotate,
  disconnect,
  logout,
  deleteLocalData,
  openLocalAccount,
  closeLocalAccount,
} = actions;

export async function previewWorkspaceRosterChange(workspaceId: string) {
  workspacesActions.requireWorkspaceCloud();
  const store = runtime.requireStore();
  const state = useVault.getState();
  const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
  if (workspace.ownerId !== state.bundle?.id) throw new Error("所有者だけが参加資格を変更できます");
  return previewRosterChange(store, workspace, state.session?.deviceId, workspacesActions.workspaceScope(store));
}

export async function departedWorkspaceMembers(workspaceId: string) {
  const store = runtime.requireStore();
  const state = useVault.getState();
  const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
  workspacesActions.requireWorkspaceCloud();
  if (workspace.ownerId !== state.bundle?.id || !workspace.rotationPending) {
    throw new Error("共有鍵の更新待ち状態ではありません");
  }
  const checkpoint = requireValue(await loadConfirmedWorkspaceCheckpoint(store, workspaceId));
  if (
    checkpoint.keyVersion !== workspace.keyVersion ||
    checkpoint.historyDigest !== workspace.history?.head.digest
  ) {
    throw new Error("検証済みの参加資格がありません");
  }
  const members = await api.v1.workspaces.members.list(workspaceId);
  if (runtime.store !== store || useVault.getState().session !== state.session) {
    throw new Error("クラウドセッションが切り替わりました");
  }
  const currentIds = new Set(members.map(({ id }) => id));
  return checkpoint.members.filter(
    (member) => member.userId !== workspace.ownerId && !currentIds.has(member.membershipId),
  );
}

export async function workspaceVerificationCode(workspaceId: string) {
  const store = runtime.requireStore();
  const userId = requireValue(useVault.getState().bundle?.id ?? useVault.getState().accountId);
  return currentWorkspaceVerificationCode(
    store,
    userId,
    workspaceId,
    useVault.getState().session?.deviceId,
  );
}

export async function verifyWorkspaceDeviceCode(
  workspaceId: string,
  peerUserId: string,
  code: string,
) {
  const store = runtime.requireStore();
  const state = useVault.getState();
  const workspace = requireValue(state.workspaces.find((w) => w.id === workspaceId));
  workspacesActions.requireWorkspaceCloud();
  const owner = workspace.ownerId === state.bundle?.id;
  const assertScope = () => {
    if (
      runtime.store !== store ||
      useVault.getState().session !== state.session ||
      useVault.getState().workspaceId !== workspaceId
    ) {
      throw new Error("ワークスペースが切り替わりました");
    }
    workspacesActions.requireWorkspaceCloud();
  };
  const expectedDevices =
    owner && navigator.onLine && state.session?.approved
      ? await api.v1.workspaces.recipients(workspaceId)
      : undefined;
  await verifyWorkspaceMemberCode({
    store,
    workspaceId,
    peerUserId: owner ? peerUserId : workspace.ownerId,
    code,
    expectedDevices,
    assertScope,
  });
  await workspacesActions.loadWorkspaces(true);
}

export function matchesVaultPageSearch(item: Item, search: string): boolean {
  if (!search) return true;
  return useVault.getState().phase === "open"
    ? runtime.pageSearchIndex.matches(item, search)
    : matchesPageSearch(item, search);
}

export function pruneVaultPageSearch(
  validIds: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): void {
  runtime.pageSearchIndex.prune(validIds);
}

export const estimateLocalBackupSize = () => {
  const store = runtime.requireStore();
  return runtime.trackStorageWork(async () => estimateBackupSize(store));
};
export const rotationRecipients = () => getRotationRecipients(runtime.requireStore());
export const listDevicesAndRememberRevocations = (userId?: string, signal?: AbortSignal) =>
  listAccountDevices(runtime.requireStore(userId), userId, signal);
export const releaseAttachmentUrl = runtime.releaseAttachmentUrl;
export const activeStore = () => runtime.store;
export const openAccountStore = (accountId: string) => runtime.openStore(accountId);
export const closeAccountStore = () => runtime.closeStore();

function handleLockChannelEvent(data: unknown) {
  const stringActions: Record<string, () => Promise<unknown>> = {
    lock: () => actions.lockVault(false, false),
    session: () => actions.checkApproval(),
    "device-revoked": () => actions.lockRevokedDevice(false, false),
  };
  if (typeof data === "string") {
    stringActions[data]?.().catch(actions.report);
    return;
  }
  if (typeof data !== "object" || data === null || !("type" in data)) return;
  const payload = data as { type?: unknown; accountId?: unknown };
  const accountId = typeof payload.accountId === "string" ? payload.accountId : undefined;
  const accountHandlers: Record<string, () => Promise<unknown>> = {
    "logout-start": () => actions.handleRemoteLogoutStart(accountId),
    logout: () => actions.handleRemoteLogout(accountId),
    "delete-local": () => actions.handleRemoteDeleteLocal(accountId),
    "keys-updated": () => actions.handleRemoteKeysUpdated(accountId),
  };
  if (typeof payload.type === "string") {
    accountHandlers[payload.type]?.().catch(actions.report);
  }
}

runtime.lockChannel?.addEventListener("message", (event) => {
  handleLockChannelEvent(event.data);
});
