import { vi } from "vite-plus/test";
import { VaultSyncStatus } from "@/application/sync/vault-sync-status.client";
import { useVault, VaultRuntime } from "@/application/vault-state.client";
import type { Workspace } from "@veylo/shared";
export const session = {
  userId: crypto.randomUUID(),
  deviceId: crypto.randomUUID(),
  approved: true,
};
export function setupStatus(cached: Workspace[] = []) {
  const runtime = new VaultRuntime();

  useVault.setState({ phase: "open", session });
  const background = vi.fn();
  const account = { lockRevokedDevice: vi.fn(async () => {}), clearCloudSession: vi.fn() };
  const status = new VaultSyncStatus(
    runtime,
    {
      scope: { pendingCount: async () => 0, conflictCount: async () => 0 },
      transition: { isOpenGeneration: (epoch) => epoch === runtime.generation },
      session: account,
      workspaces: { cachedWorkspaces: async () => cached },
    },
    background,
  );
  return { runtime, status, background, account };
}
