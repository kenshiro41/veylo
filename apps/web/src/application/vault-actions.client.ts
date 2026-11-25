import { type VaultLifecycle } from "./lifecycle/vault-lifecycle.client";
import { type VaultWorkspaces } from "./workspaces/vault-workspaces.client";
import { type VaultReading } from "./pages/vault-reading.client";
import { type VaultPages } from "./pages/vault-pages.client";
import { type VaultSync } from "./sync/vault-sync.client";
import { type VaultAccount } from "./account/vault-account.client";
import { type VaultHistory } from "./pages/vault-history.client";
import { type VaultAttachments } from "./attachments/vault-attachments.client";
import { type VaultDevices } from "./devices/vault-devices.client";
import { type VaultCore } from "./vault-core.client";
export type VaultActions = Pick<VaultLifecycle, keyof VaultLifecycle> &
  Pick<VaultWorkspaces, keyof VaultWorkspaces> &
  Pick<VaultReading, keyof VaultReading> &
  Pick<VaultPages, keyof VaultPages> &
  Pick<VaultSync, keyof VaultSync> &
  Pick<VaultAccount, keyof VaultAccount> &
  Pick<VaultDevices, keyof VaultDevices> &
  Pick<VaultHistory, keyof VaultHistory> &
  Pick<VaultAttachments, keyof VaultAttachments> &
  Pick<VaultCore, keyof VaultCore>;
