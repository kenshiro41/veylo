import { VaultAccountApproval } from "@/application/account/vault-account-approval.client";
import { VaultAccountAuth } from "@/application/account/vault-account-auth.client";
import { VaultAccountBackup } from "@/application/account/vault-account-backup.client";
import { VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { VaultAccountSession } from "@/application/account/vault-account-session.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime } from "@/application/vault-state.client";

export class VaultAccount {
  connect: VaultAccountAuth["connect"];
  unlockWithPasskey: VaultAccountAuth["unlockWithPasskey"];
  clearPendingPasskey: VaultAccountSession["clearPendingPasskey"];
  refreshSession: VaultAccountSession["refreshSession"];
  lockRevokedDevice: VaultAccountSession["lockRevokedDevice"];
  disconnect: VaultAccountSession["disconnect"];
  logout: VaultAccountSession["logout"];
  handleRemoteLogoutStart: VaultAccountSession["handleRemoteLogoutStart"];
  handleRemoteLogout: VaultAccountSession["handleRemoteLogout"];
  deleteLocalData: VaultAccountSession["deleteLocalData"];
  handleRemoteDeleteLocal: VaultAccountSession["handleRemoteDeleteLocal"];
  clearCloudSession: VaultAccountSession["clearCloudSession"];
  migrateToPasskey: VaultAccountKeys["migrateToPasskey"];
  addPasskey: VaultAccountKeys["addPasskey"];
  revokePasskey: VaultAccountKeys["revokePasskey"];
  saveKeyBundle: VaultAccountKeys["saveKeyBundle"];
  pendingKeys: VaultAccountKeys["pendingKeys"];
  connectKeys: VaultAccountKeys["connectKeys"];
  verifyMaster: VaultAccountKeys["verifyMaster"];
  requireKeyChangeCloud: VaultAccountKeys["requireKeyChangeCloud"];
  updatePassword: VaultAccountKeys["updatePassword"];
  renewDeviceApproval: VaultAccountApproval["renewDeviceApproval"];
  confirmDeviceApproval: VaultAccountApproval["confirmDeviceApproval"];
  checkApproval: VaultAccountApproval["checkApproval"];
  handlePendingApprovalOutcome: VaultAccountApproval["handlePendingApprovalOutcome"];
  backup: VaultAccountBackup["backup"];
  restore: VaultAccountBackup["restore"];

  constructor(runtime: VaultRuntime, actions: () => VaultActions) {
    const related = (): {
      auth: VaultAccountAuth;
      session: VaultAccountSession;
      keys: VaultAccountKeys;
      approval: VaultAccountApproval;
    } => components;
    const auth = new VaultAccountAuth(runtime, actions, related);
    const session = new VaultAccountSession(runtime, actions, related);
    const keys = new VaultAccountKeys(runtime, actions, related);
    const approval = new VaultAccountApproval(runtime, actions, related);
    const backup = new VaultAccountBackup(runtime, actions, related);
    const components = { auth, session, keys, approval };
    this.connect = auth.connect;
    this.unlockWithPasskey = auth.unlockWithPasskey;
    this.clearPendingPasskey = session.clearPendingPasskey;
    this.refreshSession = session.refreshSession;
    this.lockRevokedDevice = session.lockRevokedDevice;
    this.disconnect = session.disconnect;
    this.logout = session.logout;
    this.handleRemoteLogoutStart = session.handleRemoteLogoutStart;
    this.handleRemoteLogout = session.handleRemoteLogout;
    this.deleteLocalData = session.deleteLocalData;
    this.handleRemoteDeleteLocal = session.handleRemoteDeleteLocal;
    this.clearCloudSession = session.clearCloudSession;
    this.migrateToPasskey = keys.migrateToPasskey;
    this.addPasskey = keys.addPasskey;
    this.revokePasskey = keys.revokePasskey;
    this.saveKeyBundle = keys.saveKeyBundle;
    this.pendingKeys = keys.pendingKeys;
    this.connectKeys = keys.connectKeys;
    this.verifyMaster = keys.verifyMaster;
    this.requireKeyChangeCloud = keys.requireKeyChangeCloud;
    this.updatePassword = keys.updatePassword;
    this.renewDeviceApproval = approval.renewDeviceApproval;
    this.confirmDeviceApproval = approval.confirmDeviceApproval;
    this.checkApproval = approval.checkApproval;
    this.handlePendingApprovalOutcome = approval.handlePendingApprovalOutcome;
    this.backup = backup.backup;
    this.restore = backup.restore;
  }
}
