import { type VaultErrors } from "@/application/account/session-failure.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type VaultScope } from "@/application/vault-scope.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";

type Dependencies = {
  errors: Pick<VaultErrors, "report">;
  scope: Pick<VaultScope, "pendingCount">;
  transition: Pick<VaultTransitions, "isOpenGeneration">;
};

export async function awaitPendingCounts(
  runtime: VaultRuntime,
  actions: Pick<VaultScope, "pendingCount" | "conflictCount">,
) {
  let currentWrites: Promise<void>;
  let pending: number;
  let conflicts: number; // Include edits queued while stored snapshots were being decrypted.
  do {
    currentWrites = runtime.writes;
    await currentWrites.catch(() => {});
    pending = await actions.pendingCount();
    conflicts = await actions.conflictCount();
  } while (currentWrites !== runtime.writes);
  return { pending, conflicts };
}

export async function refreshPendingCount(
  runtime: VaultRuntime,
  actions: Dependencies,
  epoch: number,
  accountEpoch: number,
) {
  const current = () =>
    actions.transition.isOpenGeneration(epoch) && accountEpoch === runtime.accountGeneration;
  try {
    const pending = await actions.scope.pendingCount();
    if (current()) useVault.setState({ pending });
  } catch (error) {
    if (!current()) return;
    // A failed count must not retry a transaction that has already committed.
    useVault.setState((state) => ({ pending: Math.max(1, state.pending) }));
    actions.errors.report(error);
  }
}
