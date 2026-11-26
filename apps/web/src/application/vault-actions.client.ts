import { type VaultAccount } from "@/application/account/vault-account.client";
import { type VaultAttachments } from "@/application/attachments/vault-attachments.client";
import { type VaultDevices } from "@/application/devices/vault-devices.client";
import { type VaultLifecycle } from "@/application/lifecycle/vault-lifecycle.client";
import { type VaultHistory } from "@/application/pages/vault-history.client";
import { type VaultPages } from "@/application/pages/vault-pages.client";
import { type VaultReading } from "@/application/pages/vault-reading.client";
import { type VaultSync } from "@/application/sync/vault-sync.client";
import { type VaultCore } from "@/application/vault-core.client";
import { type VaultWorkspaces } from "@/application/workspaces/vault-workspaces.client";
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
