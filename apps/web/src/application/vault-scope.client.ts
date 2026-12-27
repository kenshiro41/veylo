import { type VaultRuntime, useVault } from "@/application/vault-state.client";
export class VaultScope {
  constructor(private runtime: VaultRuntime) {}
  personalVault = () => useVault.getState().bundle?.vaults.find((vault) => vault.kind === "notes");
  notesVault = () => {
    const state = useVault.getState();
    const workspace = state.workspaces.find(
      (w) => w.id === state.workspaceId && (w.access || w.grantRequired),
    );
    return workspace
      ? { id: workspace.id, keyVersion: workspace.keyVersion ?? 1, kind: "notes" as const }
      : this.personalVault();
  };
  pendingCount = () =>
    this.runtime.store ? this.runtime.store.pendingCount() : Promise.resolve(0);
  conflictCount = () => {
    const vaultId = this.notesVault()?.id;
    if (!this.runtime.store || !vaultId) return Promise.resolve(0);
    return this.runtime.store.conflictCountByVault(vaultId);
  };
}
