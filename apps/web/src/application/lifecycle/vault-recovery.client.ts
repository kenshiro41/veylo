import { type VaultAccountKeys } from "@/application/account/vault-account-keys.client";
import { type VaultAccountSession } from "@/application/account/vault-account-session.client";
import { type ApprovalCommit } from "@/application/devices/device-approval.client";
import {
  loadDeviceIdentity,
  openRuntimeVak,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import { loadApprovalRequest } from "@/application/devices/device-trust.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type LocalStore } from "@veylo/storage";

type Dependencies = {
  keys: Pick<VaultAccountKeys, "pendingKeys">;
  session: Pick<VaultAccountSession, "refreshSession">;
};

export async function recoveryApproval(
  store: LocalStore,
  actions: Dependencies,
): Promise<ApprovalCommit | undefined> {
  const { session } = useVault.getState();
  if (!session?.approved || !(await actions.keys.pendingKeys(store))) return;
  const request = await loadApprovalRequest(store, session);
  if (request) return { request };
}

export async function maybeStoreRecoverySelfGrant(
  store: LocalStore,
  runtime: VaultRuntime,
  actions: Dependencies,
) {
  const sealed = runtime.sealedVak;
  const { session, approvalRequest } = useVault.getState();
  if (!sealed || !navigator.onLine || !session?.approved || approvalRequest) return;
  const identity = await loadDeviceIdentity(store);
  if (!identity || identity.deviceId !== session.deviceId) return;
  const vakBytes = await openRuntimeVak(sealed);
  try {
    await storeSelfDeviceGrant(identity, session.userId, vakBytes, sealed.keyVersion);
    await actions.session.refreshSession();
    runtime.lockChannel?.postMessage("session");
  } catch {
    // Keep the unlocked vault usable; subsequent unlock retries self-grant persistence.
  } finally {
    vakBytes.fill(0);
  }
}
