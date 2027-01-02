import { estimateBackupSize } from "@/application/backup/backup.client";
import {
  listDevicesAndRememberRevocations as listAccountDevices,
  rotationRecipients as getRotationRecipients,
} from "@/application/devices/device-rotation.client";
import { handleLockChannelEvent } from "@/application/lifecycle/lock-channel.client";
import { canComment } from "@/application/pages/comment-access.client";
import type { CommentChange } from "@/application/pages/page-comments.client";
import type { PageDocument, SuggestionReviewChange } from "@/application/pages/page-crdt.client";
import { buildPageTitleLookup, matchesPageSearch } from "@/application/pages/page-search.client";
import { createVaultFeatures } from "@/application/vault-features.client";
import { runtime } from "@/application/vault-runtime.client";
import { useVault, type VaultState } from "@/application/vault-state.client";
import {
  copyHeldWorkspaceDraftsToPersonal as copyHeldDrafts,
  listHeldWorkspaceDrafts as listHeldDrafts,
  recoverHeldWorkspaceDrafts,
  publishHeldWorkspaceDrafts as publishHeldDrafts,
} from "@/application/workspaces/workspace-held-drafts.client";
import {
  decryptWorkspaceMembersProfiles,
  loadWorkspaceMemberAvatarUrl,
  type DecryptedMemberProfile,
} from "@/application/workspaces/workspace-member-profiles.client";
import { syncWorkspaceProfiles as runWorkspaceProfileSync } from "@/application/workspaces/workspace-profile-sync.client";
import { createWorkspaceRosterActions } from "@/application/workspaces/workspace-roster-actions.client";
import {
  currentWorkspaceVerificationCode,
  verifyWorkspaceMemberCode,
} from "@/application/workspaces/workspace-trust.client";
import { api } from "@veylo/api-client";
import { type Item } from "@veylo/core";
import { requireValue, type Workspace, type WorkspaceMember } from "@veylo/shared";
import { createAdmissionActions } from "./workspaces/workspace-admission.client";
import { createOwnerRecoveryActions } from "./workspaces/workspace-owner-reset.client";

export { errorMessage } from "@/application/vault-error.client";
export { useVault, isCloudAccount, isWorkspaceReadOnly } from "@/application/vault-state.client";
export { reauthenticate } from "@/application/account/passkeys.client";
export { pickCollaboratorColor } from "@/application/pages/page-collaboration.client";
export { generateRecoveryKey } from "@veylo/crypto";

const features = createVaultFeatures(runtime);
const {
  workspaces: workspacesActions,
  transition,
  reading,
  sync,
  approval,
  errors,
  keys,
  lifecycle,
  session,
  logout: logoutActions,
} = features;
const draftActions = { transition, reading, sync };
const channelActions = { approval, errors, keys, lifecycle, session, logout: logoutActions };
const workspaceRosterActions = createWorkspaceRosterActions(runtime, workspacesActions);
export const ownerRecoveryActions = createOwnerRecoveryActions(runtime, workspacesActions);
export const workspaceAdmissionActions = createAdmissionActions(runtime, workspacesActions);
export const { report } = features.errors;
export const { markPageDirty, hasPageDocument, pageDocument } = features.documents;
export const { ensurePageDocument } = features.reading;
export const {
  getAwareness: pageAwareness,
  activatePage: activatePageAwareness,
  usePresence: usePagePresence,
} = features.collaboration;
export const {
  switchWorkspace,
  createWorkspace,
  renameWorkspace,
  inviteToWorkspace,
  stopSharing,
  rotateWorkspaceKeys,
  removeWorkspaceMembers,
  leaveWorkspace,
  joinWorkspace,
} = features.workspaces;
export const { syncInBackground, syncStatus, pollSync, resumeSync, syncNow } = features.sync;
export async function notifyMemberMention(workspaceId: string, pageId: string, userId: string) {
  const sender = useVault.getState().session;
  if (!sender || sender.userId === userId) return;
  await runtime.flushWrites();
  await syncNow();
  const state = useVault.getState();
  if (
    state.phase === "open" &&
    state.session?.userId === sender.userId &&
    state.workspaceId === workspaceId &&
    !state.saveFailed &&
    !state.unsaved &&
    !state.pending
  ) {
    await api.v1.push.mention(workspaceId, pageId, userId);
  }
}
export const { refreshSession, disconnect } = features.session;
export const { logout, deleteLocalData } = features.logout;
export const {
  migrateToPasskey,
  migrateLegacyLocalVault,
  addPasskey,
  updateAccountDisplayName,
  updateAccountAvatar,
  removeAccountAvatar,
  listLocalPasskeys,
  revokePasskey,
  connectKeys,
  verifyMaster,
} = features.keys;
export const { initialize, openVault, lockVault } = features.lifecycle;
export const { openLocalAccount, closeLocalAccount } = features.lifecycle.localAccounts;
export const { createLocalVault, createSyncedVault } = features.creation;
export const { rotate } = features.rotation;
export const { connect, unlockWithPasskey } = features.auth;
export const { confirmDeviceApproval, renewDeviceApproval, startOobApproval, checkApproval } =
  features.approval;
export const { backup, restore } = features.backup;
export const {
  approveDevice,
  devicePairingCode,
  pinPeerDevice,
  rejectDevice,
  revokeDevice,
  recoverDevice,
  registerRecoveryKey,
} = features.devices;
export const {
  save,
  restoreRevision,
  updatePage,
  updateTag,
  saveEditorBody,
  retryLocalSaves,
  add,
  createFromStandardTemplate,
  duplicatePage,
  saveTemplate,
  createFromTemplate,
  openDailyNote,
  readDailySettings,
  saveDailySettings,
  movePage,
  importNotion,
  remove,
} = features.pages;
export const { history, conflicts, resolve } = features.history;
export const {
  uploadAttachment,
  attachmentUrl,
  inspectAttachment,
  attachmentPdfUrl,
  snapshotAttachment,
  exportAttachment,
  quarantinedAttachments,
  recoverQuarantinedAttachment,
  discardQuarantinedAttachment,
} = features.attachments;
export const { watchVault, watchDevices } = features.connections;
export const { capture: capturePageRead } = features.offline;
export const { hydratePages } = features.sync;
export const { checkOfflinePage, fetchOfflinePage, listOfflineCache, releaseOfflineCache } =
  features.offline;
export const { listTrash, restoreTrash, purgeTrash } = features.trash;
export function listHeldWorkspaceDrafts() {
  const state = useVault.getState();
  if (state.phase !== "open" || !state.bundle || !runtime.store) return Promise.resolve([]);
  return listHeldDrafts({
    store: runtime.store,
    bundle: state.bundle,
    keys: runtime.keys,
  });
}

export const copyHeldWorkspaceDraftsToPersonal = (workspaceId: string) =>
  recoverHeldWorkspaceDrafts(runtime, draftActions, workspaceId, copyHeldDrafts);

export function publishHeldWorkspaceDrafts(workspaceId: string) {
  workspacesActions.requireWorkspaceCloud();
  return recoverHeldWorkspaceDrafts(runtime, draftActions, workspaceId, publishHeldDrafts);
}

export const previewWorkspaceRosterChange = (
  workspaceId: string,
  roleChange?: Parameters<typeof workspaceRosterActions.preview>[1],
  removedIds?: string[],
) => workspaceRosterActions.preview(workspaceId, roleChange, removedIds);
export const departedWorkspaceMembers = (workspaceId: string) =>
  workspaceRosterActions.departed(workspaceId);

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
  await syncNow();
}

export function vaultPageUpdatedAt(id: string) {
  return runtime.loadedPages.get(id)?.updatedAt;
}

export function matchesVaultPageSearch(item: Item, search: string): boolean {
  if (!search) return true;
  const state = useVault.getState();
  return state.phase === "open"
    ? runtime.pageSearchIndex.matches(item, search, buildPageTitleLookup(state.items))
    : matchesPageSearch(item, search);
}

export function pruneVaultPageSearch(
  validIds: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): void {
  runtime.pageSearchIndex.prune(validIds);
  runtime.pageBacklinkIndex.prune(validIds);
}

const EMPTY_BACKLINKS = { entries: [], uncachedCount: 0 };

export const deriveVaultPageBacklinks = (s: VaultState, targetPageId: string, baseUrl?: string) => {
  if (s.phase !== "open") return EMPTY_BACKLINKS;
  return runtime.pageBacklinkIndex.derive({
    items: s.items,
    uncachedIds: s.uncachedPages,
    targetPageId,
    currentWorkspaceId: s.workspaceId,
    baseUrl,
  });
};

export const estimateLocalBackupSize = () => {
  const store = runtime.requireStore();
  return runtime.trackStorageWork(async () => estimateBackupSize(store));
};
export const rotationRecipients = () => getRotationRecipients(runtime.requireStore());
export const listDevicesAndRememberRevocations = (userId?: string, signal?: AbortSignal) =>
  listAccountDevices(runtime.requireStore(userId), userId, signal);
export const releaseAttachmentUrl = runtime.releaseAttachmentUrl;
export const syncWorkspaceProfiles = () => runWorkspaceProfileSync(runtime);
export const refreshWorkspaces = () => workspacesActions.loadWorkspaces(true);
export const decryptWorkspaceMembers = (
  workspace: Pick<Workspace, "id" | "ownerId" | "keyVersion" | "ownerProfile">,
  members: WorkspaceMember[],
) => decryptWorkspaceMembersProfiles(runtime.keys, workspace, members);
export const loadWorkspaceMemberAvatar = (
  workspace: Pick<Workspace, "id" | "keyVersion">,
  userId: string,
  profile: DecryptedMemberProfile,
  signal?: AbortSignal,
) => loadWorkspaceMemberAvatarUrl({ runtime, workspace, userId, profile, signal });
export const activeStore = () => runtime.store;
export const openAccountStore = (accountId: string) => runtime.openStore(accountId);
export const closeAccountStore = () => runtime.closeStore();

runtime.lockChannel?.addEventListener("message", (event) => {
  handleLockChannelEvent(channelActions, event.data);
});

export function pageThreads(page: PageDocument) {
  return requireValue(runtime.crdt).readThreads(page.doc);
}

export function changePageComment(page: PageDocument, change: CommentChange) {
  const state = useVault.getState();
  const item = state.items.find((entry) => entry.id === page.id);
  if (
    !canComment(state) ||
    runtime.locking ||
    state.workspaceId !== runtime.loadedVaultId ||
    state.selected !== page.id ||
    !item ||
    item.locked ||
    state.uncachedPages.has(page.id) ||
    runtime.pageDocuments.get(page.id) !== page
  ) {
    throw new Error("このページのコメントを変更できません");
  }
  // Check the encrypted snapshot size before changing the live document.
  const crdt = requireValue(runtime.crdt);
  const candidate = crdt.clonePage(page);
  try {
    crdt.applyComment(candidate.doc, change, requireValue(state.bundle).id);
    crdt.mergePage(page, candidate);
  } finally {
    candidate.doc.destroy();
  }
  return saveEditorBody(page.id, page.doc);
}

export function pageSuggestions(page: PageDocument) {
  return requireValue(runtime.crdt).readSuggestions(page.doc);
}

export function reviewPageSuggestion(page: PageDocument, change: SuggestionReviewChange) {
  const state = useVault.getState();
  const item = state.items.find((entry) => entry.id === page.id);
  if (
    !canComment(state) ||
    runtime.locking ||
    state.workspaceId !== runtime.loadedVaultId ||
    state.selected !== page.id ||
    !item ||
    item.locked ||
    state.uncachedPages.has(page.id) ||
    runtime.pageDocuments.get(page.id) !== page
  ) {
    throw new Error("このページの変更提案を操作できません");
  }
  const crdt = requireValue(runtime.crdt);
  const candidate = crdt.clonePage(page);
  try {
    crdt.resolveSuggestions(candidate.doc, change);
    crdt.mergePage(page, candidate);
  } finally {
    candidate.doc.destroy();
  }
  return saveEditorBody(page.id, page.doc);
}
