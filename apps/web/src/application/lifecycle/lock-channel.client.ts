import { type VaultErrors } from "@/application/account/session-failure.client";
import { type VaultAccountApproval } from "@/application/account/vault-account-approval.client";
import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountLogout } from "@/application/account/vault-account-logout.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";

type Dependencies = {
  approval: Pick<VaultAccountApproval, "checkApproval">;
  errors: Pick<VaultErrors, "report">;
  keys: Pick<VaultAccountKeys, "handleRemoteKeysUpdated">;
  lifecycle: Pick<VaultLifecycle, "lockVault">;
  session: Pick<VaultAccountSession, "lockRevokedDevice">;
  logout: Pick<
    VaultAccountLogout,
    "handleRemoteDeleteLocal" | "handleRemoteLogout" | "handleRemoteLogoutStart"
  >;
};
export function handleLockChannelEvent(actions: Dependencies, data: unknown) {
  const stringActions: Record<string, () => Promise<unknown>> = {
    lock: () => actions.lifecycle.lockVault(false, false),
    session: () => actions.approval.checkApproval(),
    "device-revoked": () => actions.session.lockRevokedDevice(false, false),
  };
  if (typeof data === "string") {
    stringActions[data]?.().catch(actions.errors.report);
    return;
  }
  if (typeof data !== "object" || data === null || !("type" in data)) return;
  const payload = data as { type?: unknown; accountId?: unknown };
  const accountId = typeof payload.accountId === "string" ? payload.accountId : undefined;
  const accountHandlers: Record<string, () => Promise<unknown>> = {
    "logout-start": () => actions.logout.handleRemoteLogoutStart(accountId),
    logout: () => actions.logout.handleRemoteLogout(accountId),
    "delete-local": () => actions.logout.handleRemoteDeleteLocal(accountId),
    "keys-updated": () => actions.keys.handleRemoteKeysUpdated(accountId),
  };
  if (typeof payload.type === "string") {
    accountHandlers[payload.type]?.().catch(actions.errors.report);
  }
}
