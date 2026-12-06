import { type VaultActions } from "@/application/vault-actions.client";
import { type VaultRuntime } from "@/application/vault-state.client";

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
