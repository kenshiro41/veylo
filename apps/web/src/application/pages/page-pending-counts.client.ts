import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime, useVault } from "@/application/vault-state.client";

export async function awaitPendingCounts(
  runtime: VaultRuntime,
  actions: Pick<VaultActions, "pendingCount" | "conflictCount">,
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
  actions: Pick<VaultActions, "isOpenGeneration" | "pendingCount" | "report">,
  epoch: number,
  accountEpoch: number,
) {
  const current = () =>
    actions.isOpenGeneration(epoch) && accountEpoch === runtime.accountGeneration;
  try {
    const pending = await actions.pendingCount();
    if (current()) useVault.setState({ pending });
  } catch (error) {
    if (!current()) return;
    // A failed count must not retry a transaction that has already committed.
    useVault.setState((state) => ({ pending: Math.max(1, state.pending) }));
    actions.report(error);
  }
}
