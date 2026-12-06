import {
  decryptAttachment,
  decryptItem,
  itemKey,
  workspaceKeyBytes,
  type Unlocked,
} from "@veylo/crypto";
import type { EncryptedItem, KeyBundle, Workspace } from "@veylo/shared";
import type { LocalStore } from "@veylo/storage";

export async function verifyLocalKeys(
  store: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  workspaces: Workspace[],
) {
  const personalVaults = new Set(bundle.vaults.map((vault) => vault.id));
  const samples = new Map<string, EncryptedItem>();
  const collect = (item: EncryptedItem) => {
    const id = `${item.vaultId}:${item.keyVersion}`;
    if (personalVaults.has(item.vaultId) && !samples.has(id)) samples.set(id, item);
  };
  await store.items.each(({ item }) => collect(item));
  await store.revisions.each(({ item }) => collect(item));
  await store.queue.each(({ item }) => collect(item));
  await store.conflicts.each(({ local, remote }) => {
    collect(local);
    collect(remote);
  });
  for (const item of samples.values()) await decryptItem(itemKey(keys, item), item);
  const verified = new Set(samples.keys());
  for (const workspace of workspaces) {
    if (!workspace.access) continue;
    const id = `${workspace.access.vaultId}:${workspace.access.keyVersion}`;
    if (verified.has(id)) continue;
    (await workspaceKeyBytes(keys, bundle, workspace)).fill(0);
    verified.add(id);
  }
  await verifyAttachmentKeys(store, personalVaults, keys, verified);
}

async function verifyAttachmentKeys(
  store: LocalStore,
  personalVaults: Set<string>,
  keys: Unlocked,
  verified: Set<string>,
) {
  const samples = new Map<string, Parameters<typeof decryptAttachment>[1]>();
  await store.attachments.each(({ asset }) => {
    const id = `${asset.vaultId}:${asset.keyVersion}`;
    if (personalVaults.has(asset.vaultId) && !verified.has(id) && !samples.has(id)) {
      samples.set(id, asset);
    }
  });
  for (const asset of samples.values()) (await decryptAttachment(keys, asset)).fill(0);
}
