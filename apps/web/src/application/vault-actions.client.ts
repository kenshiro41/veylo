import { type VaultLifecycle } from "./vault-lifecycle.client";
import { type VaultWorkspaces } from "./vault-workspaces.client";
import { type VaultReading } from "./vault-reading.client";
import { type VaultPages } from "./vault-pages.client";
import { type VaultSync } from "./vault-sync.client";
import { type VaultAccount } from "./vault-account.client";
import { type VaultHistory } from "./vault-history.client";
import { type VaultAttachments } from "./vault-attachments.client";
import { type VaultDevices } from "./vault-devices.client";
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
