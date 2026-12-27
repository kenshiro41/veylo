import { type VaultAccount } from "@/application/account/vault-account.client";
import { type VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { type VaultDevices } from "@/application/devices/vault-devices.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { type VaultHistory } from "@/application/pages/vault-history.client";
import { type VaultPages } from "@/application/pages/vault-pages.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultCore } from "@/application/vault-core.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
export type VaultActions = Pick<VaultLifecycle, keyof VaultLifecycle> &
  Omit<VaultWorkspaces, "workspaceScope"> &
  Pick<VaultReading, keyof VaultReading> &
  Pick<VaultPages, keyof VaultPages> &
  Pick<VaultSync, keyof VaultSync> &
  Pick<VaultAccount, keyof VaultAccount> &
  Pick<VaultDevices, keyof VaultDevices> &
  Pick<VaultHistory, keyof VaultHistory> &
  Pick<VaultAttachments, keyof VaultAttachments> &
  Pick<VaultCore, keyof VaultCore>;

export function handleLockChannelEvent(actions: VaultActions, data: unknown) {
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
