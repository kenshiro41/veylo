import { type VaultErrors } from "@/application/account/session-failure.client";
import { type VaultAccountApproval } from "@/application/account/vault-account-approval.client";
import { type VaultAccountAuth } from "@/application/account/vault-account-auth.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { type VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type PageSession } from "@/application/pages/page-session.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultScope } from "@/application/vault-scope.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";

export type VaultAccountAuthDependencies = {
  keys: Pick<
    VaultAccountKeys,
    "connectKeys" | "isRegisteredVault" | "pendingKeys" | "saveKeyBundle"
  >;
  lifecycle: Pick<VaultLifecycle, "openWithAccessKey">;
  session: Pick<
    VaultAccountSession,
    | "acceptSession"
    | "applyConnectedSession"
    | "clearCloudSession"
    | "clearPendingPasskey"
    | "lockRevokedDevice"
    | "rememberPendingUnlock"
    | "sessionApproval"
  >;
  sync: Pick<VaultSync, "reportSyncFailure" | "syncInBackground" | "syncNow">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

export type VaultAccountApprovalDependencies = {
  auth: Pick<VaultAccountAuth, "continuePasskeyOpen">;
  keys: Pick<VaultAccountKeys, "connectKeys" | "pendingKeys">;
  lifecycle: Pick<VaultLifecycle, "openWithAccessKey">;
  session: Pick<
    VaultAccountSession,
    | "clearPendingPasskey"
    | "lockRevokedDevice"
    | "pendingUnlockProof"
    | "refreshSession"
    | "refreshSessionStatus"
  >;
  sync: Pick<VaultSync, "reportSyncFailure" | "syncInBackground" | "syncNow">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

export type VaultAccountKeysDependencies = {
  lifecycle: Pick<VaultLifecycle, "lockVault" | "openWithAccessKey">;
  session: Pick<VaultAccountSession, "clearCloudSession" | "refreshSession">;
  sync: Pick<VaultSync, "syncNow">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces">;
};

export type VaultAccountBackupDependencies = {
  attachments: Pick<VaultAttachments, "loadAttachment">;
  documents: Pick<PageSession, "assertSaved" | "clearPages">;
  keys: Pick<VaultAccountKeys, "verifyMaster">;
  reading: Pick<VaultReading, "refresh">;
  sync: Pick<VaultSync, "syncForBackup">;
  transition: Pick<
    VaultTransitions,
    | "acquireEditor"
    | "assertNotLocked"
    | "holdsEditorLock"
    | "releaseEditor"
    | "runLifecycleTransition"
  >;
  workspaces: Pick<VaultWorkspaces, "loadWorkspaces">;
};

export type VaultAccountSessionDependencies = {
  keys: Pick<VaultAccountKeys, "pendingKeys">;
  lifecycle: Pick<VaultLifecycle, "lockVault">;
  sync: Pick<VaultSync, "reportSyncFailure" | "resetSyncQueue">;
};

export type VaultCreationDependencies = {
  keys: Pick<VaultAccountKeys, "pendingKeys">;
  reading: Pick<VaultReading, "recordLoadedVault">;
  sync: Pick<VaultSync, "syncInBackground">;
  transition: Pick<
    VaultTransitions,
    | "acquireEditor"
    | "assertNotLocked"
    | "holdsEditorLock"
    | "releaseEditor"
    | "runLifecycleTransition"
  >;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces" | "workspaceState">;
};

export type VaultRotationDependencies = {
  documents: Pick<PageSession, "assertSaved" | "clearPages">;
  keys: Pick<VaultAccountKeys, "requireKeyChangeCloud" | "saveKeyBundle">;
  reading: Pick<VaultReading, "refresh">;
  sync: Pick<VaultSync, "reportSyncFailure" | "syncNow">;
  transition: Pick<
    VaultTransitions,
    "acquireEditor" | "assertNotLocked" | "releaseEditor" | "runLifecycleTransition"
  >;
  workspaces: Pick<VaultWorkspaces, "loadWorkspaces">;
};

export type VaultLifecycleDependencies = {
  documents: Pick<PageSession, "clearPages">;
  errors: Pick<VaultErrors, "report">;
  keys: Pick<VaultAccountKeys, "connectKeys" | "pendingKeys" | "saveKeyBundle">;
  reading: Pick<VaultReading, "refresh">;
  scope: Pick<VaultScope, "personalVault">;
  session: Pick<
    VaultAccountSession,
    "clearCloudSession" | "clearPendingPasskey" | "refreshSession"
  >;
  sync: Pick<VaultSync, "resetSyncQueue" | "syncNow">;
  transition: Pick<
    VaultTransitions,
    | "acquireEditor"
    | "assertNotLocked"
    | "releaseEditor"
    | "retainEditor"
    | "runLifecycleTransition"
    | "runTeardown"
  >;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces" | "loadWorkspaces">;
};

export type VaultPagesDependencies = {
  documents: Pick<
    PageSession,
    "assertSaved" | "clearPages" | "failedSave" | "markPageDirty" | "savedPage"
  >;
  errors: Pick<VaultErrors, "report">;
  reading: Pick<
    VaultReading,
    | "ensurePageDocument"
    | "evictIdlePageDocuments"
    | "recordImportedPages"
    | "recordLocalSave"
    | "refresh"
  >;
  scope: Pick<VaultScope, "notesVault" | "pendingCount">;
  sync: Pick<VaultSync, "hydratePages" | "syncInBackground">;
  transition: Pick<
    VaultTransitions,
    "assertNotLocked" | "assertOpenGeneration" | "isOpenGeneration"
  >;
};

export type VaultReadingDependencies = {
  errors: Pick<VaultErrors, "report">;
  scope: Pick<VaultScope, "conflictCount" | "notesVault" | "pendingCount">;
  transition: Pick<VaultTransitions, "assertOpenGeneration" | "isOpenGeneration">;
};

export type VaultHistoryDependencies = {
  documents: Pick<PageSession, "assertSaved">;
  reading: Pick<VaultReading, "assertPageIdentity" | "refresh">;
  scope: Pick<VaultScope, "notesVault">;
  sync: Pick<VaultSync, "syncNow">;
  transition: Pick<VaultTransitions, "assertOpenGeneration" | "isOpenGeneration">;
};

export type VaultOfflineDependencies = {
  reading: Pick<VaultReading, "refresh">;
  attachments: Pick<VaultAttachments, "loadAttachment" | "hasVerifiedAttachment">;
  scope: Pick<VaultScope, "notesVault" | "personalVault">;
  sync: Pick<VaultSync, "hydratePages">;
  transition: Pick<VaultTransitions, "assertNotLocked" | "assertOpenGeneration">;
};

export type VaultTrashDependencies = {
  documents: Pick<PageSession, "assertSaved">;
  reading: Pick<VaultReading, "assertPageIdentity" | "refresh">;
  scope: Pick<VaultScope, "notesVault" | "personalVault">;
  sync: Pick<VaultSync, "hydratePages" | "syncInBackground" | "syncNow">;
  transition: Pick<VaultTransitions, "assertNotLocked" | "assertOpenGeneration">;
};

export type VaultDevicesDependencies = {
  lifecycle: Pick<VaultLifecycle, "openVault">;
  session: Pick<VaultAccountSession, "lockRevokedDevice" | "refreshSession">;
  sync: Pick<VaultSync, "syncInBackground" | "syncNow">;
  transition: Pick<VaultTransitions, "assertNotLocked">;
};

export type VaultWorkspacesDependencies = {
  documents: Pick<PageSession, "assertSaved" | "clearPages">;
  reading: Pick<VaultReading, "refresh">;
  scope: Pick<VaultScope, "personalVault">;
  sync: Pick<
    VaultSync,
    "hasPendingSync" | "reportSyncFailure" | "resetSyncQueue" | "syncInBackground"
  >;
  transition: Pick<VaultTransitions, "assertNotLocked" | "isOpenGeneration">;
};

export type VaultSyncDependencies = {
  approval: Pick<VaultAccountApproval, "checkApproval">;
  errors: Pick<VaultErrors, "report">;
  keys: Pick<VaultAccountKeys, "connectKeys">;
  lifecycle: Pick<VaultLifecycle, "initialize">;
  reading: Pick<
    VaultReading,
    "assertPageIdentity" | "cacheVerifiedNavigation" | "refresh" | "validateIncomingItem"
  >;
  scope: Pick<VaultScope, "conflictCount" | "notesVault" | "pendingCount" | "personalVault">;
  session: Pick<VaultAccountSession, "clearCloudSession" | "lockRevokedDevice">;
  transition: Pick<VaultTransitions, "assertOpenGeneration" | "isOpenGeneration">;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces" | "loadWorkspaces">;
};

export type VaultAttachmentsDependencies = {
  scope: Pick<VaultScope, "notesVault" | "pendingCount">;
  transition: Pick<
    VaultTransitions,
    "assertNotLocked" | "assertOpenGeneration" | "isOpenGeneration"
  >;
  workspaces: Pick<VaultWorkspaces, "cachedWorkspaces">;
};
