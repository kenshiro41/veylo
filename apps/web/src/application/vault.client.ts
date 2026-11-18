import { VaultRuntime } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
export { db, useVault } from "./vault-state.client";
export { reauthenticate } from "./passkeys.client";
import { VaultLifecycle } from "./vault-lifecycle.client";
import { VaultWorkspaces } from "./vault-workspaces.client";
import { VaultReading } from "./vault-reading.client";
import { VaultPages } from "./vault-pages.client";
import { VaultSync } from "./vault-sync.client";
import { VaultAccount } from "./vault-account.client";
import { VaultHistory } from "./vault-history.client";
import { VaultAttachments } from "./vault-attachments.client";
import { VaultCore } from "./vault-core.client";
const runtime = new VaultRuntime();
const lifecycleActions = new VaultLifecycle(runtime, () => actions);
const workspacesActions = new VaultWorkspaces(runtime, () => actions);
const readingActions = new VaultReading(runtime, () => actions);
const pagesActions = new VaultPages(runtime, () => actions);
const syncActions = new VaultSync(runtime, () => actions);
const accountActions = new VaultAccount(runtime, () => actions);
const historyActions = new VaultHistory(runtime, () => actions);
const attachmentsActions = new VaultAttachments(runtime, () => actions);
const coreActions = new VaultCore(runtime, () => actions);
const actions: VaultActions = {
  initialize: lifecycleActions.initialize,
  isOfflineOrUnauthenticated: lifecycleActions.isOfflineOrUnauthenticated,
  initializeVault: lifecycleActions.initializeVault,
  createVault: lifecycleActions.createVault,
  openVault: lifecycleActions.openVault,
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
  joinWorkspace: workspacesActions.joinWorkspace,
  incomingCandidate: readingActions.incomingCandidate,
  assertPageIdentity: readingActions.assertPageIdentity,
  validateCandidatePage: readingActions.validateCandidatePage,
  validateIncomingItem: readingActions.validateIncomingItem,
  assertKnownVault: readingActions.assertKnownVault,
  refreshPage: readingActions.refreshPage,
  refresh: readingActions.refresh,
  save: pagesActions.save,
  updatePage: pagesActions.updatePage,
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
  shouldSyncAgain: syncActions.shouldSyncAgain,
  syncIteration: syncActions.syncIteration,
  upgradeQueuedItems: syncActions.upgradeQueuedItems,
  uploadPendingAttachment: syncActions.uploadPendingAttachment,
  syncVault: syncActions.syncVault,
  applyRealtimeEvents: syncActions.applyRealtimeEvents,
  runSync: syncActions.runSync,
  connect: accountActions.connect,
  saveKeyBundle: accountActions.saveKeyBundle,
  validateRemoteBundle: accountActions.validateRemoteBundle,
  connectKeys: accountActions.connectKeys,
  checkApproval: accountActions.checkApproval,
  verifyMaster: accountActions.verifyMaster,
  requireKeyChangeCloud: accountActions.requireKeyChangeCloud,
  updatePassword: accountActions.updatePassword,
  backup: accountActions.backup,
  restore: accountActions.restore,
  disconnect: accountActions.disconnect,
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
  assertNotLocked: coreActions.assertNotLocked,
  isOpenGeneration: coreActions.isOpenGeneration,
  assertOpenGeneration: coreActions.assertOpenGeneration,
  markPageDirty: coreActions.markPageDirty,
  savedPage: coreActions.savedPage,
  failedSave: coreActions.failedSave,
  assertSaved: coreActions.assertSaved,
  pageDocument: coreActions.pageDocument,
  watchPage: coreActions.watchPage,
  clearPages: coreActions.clearPages,
  acquireEditor: coreActions.acquireEditor,
  releaseEditor: coreActions.releaseEditor,
  personalVault: coreActions.personalVault,
  notesVault: coreActions.notesVault,
  pendingCount: coreActions.pendingCount,
  conflictCount: coreActions.conflictCount,
  report: coreActions.report,
  errorMessage: coreActions.errorMessage,
};
export const {
  markPageDirty,
  pageDocument,
  watchPage,
  switchWorkspace,
  createWorkspace,
  renameWorkspace,
  inviteToWorkspace,
  stopSharing,
  joinWorkspace,
  report,
  initialize,
  createVault,
  openVault,
  lockVault,
  save,
  updatePage,
  retryLocalSaves,
  add,
  movePage,
  importNotion,
  remove,
  syncInBackground,
  syncNow,
  connect,
  connectKeys,
  checkApproval,
  verifyMaster,
  updatePassword,
  backup,
  restore,
  history,
  conflicts,
  resolve,
  uploadAttachment,
  attachmentUrl,
  rotate,
  disconnect,
} = actions;
runtime.lockChannel?.addEventListener("message", (event) => {
  if (event.data === "lock") actions.lockVault(false, false).catch(actions.report);
});
