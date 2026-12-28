import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";
import { type KeyBundle } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type ActiveVaultGuard = {
  runtime: VaultRuntime;
  store: LocalStore;
  bundleId: string;
  lockEpoch: number;
  accountEpoch: number;
  sessionEpoch: number;
};

export function isActiveApprovedCloudVault(guard: ActiveVaultGuard) {
  const { runtime, store, bundleId, lockEpoch, accountEpoch, sessionEpoch } = guard;
  const state = useVault.getState();
  return (
    runtime.lockGeneration === lockEpoch &&
    runtime.accountGeneration === accountEpoch &&
    runtime.sessionGeneration === sessionEpoch &&
    runtime.store === store &&
    state.phase === "open" &&
    state.bundle?.id === bundleId &&
    state.session?.approved === true &&
    state.session.userId === bundleId
  );
}

export function assertActiveApprovedCloudVault(
  guard: ActiveVaultGuard,
  actions: { transition: Pick<VaultTransitions, "assertNotLocked"> },
) {
  actions.transition.assertNotLocked(guard.lockEpoch);
  if (!isActiveApprovedCloudVault(guard)) {
    throw new Error("承認済みのクラウドアカウントで保管庫を開いてください");
  }
}

export function makeVaultGuard(
  runtime: VaultRuntime,
  store: LocalStore,
  bundleId: string,
  lockEpoch = runtime.lockGeneration,
): ActiveVaultGuard {
  return {
    runtime,
    store,
    bundleId,
    lockEpoch,
    accountEpoch: runtime.accountGeneration,
    sessionEpoch: runtime.sessionGeneration,
  };
}

export function captureActiveGuard(
  runtime: VaultRuntime,
  store: LocalStore,
  userId: string,
): { bundle: KeyBundle; guard: ActiveVaultGuard } | undefined {
  const { phase, bundle } = useVault.getState();
  if (phase !== "open" || !bundle || bundle.id !== userId || runtime.store !== store) return;
  return { bundle, guard: makeVaultGuard(runtime, store, bundle.id) };
}
