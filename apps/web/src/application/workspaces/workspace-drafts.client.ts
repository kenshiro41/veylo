import { decryptItem, itemKey, type Unlocked } from "@veylo/crypto";
import { type EncryptedItem, type Workspace } from "@veylo/shared";
import { type LocalStore, pendingDraftKeyVersion } from "@veylo/storage";

export function workspaceAllowsWrites(workspace: Workspace | undefined) {
  return !(
    workspace &&
    (workspace.role === "viewer" || workspace.rotationPending || workspace.revoked)
  );
}

export function requiresCurrentWorkspaceDrafts(
  workspace: Workspace | undefined,
  accountId: string | undefined,
) {
  return Boolean(workspace && (workspace.keyVersion ?? 1) > 1 && workspace.ownerId !== accountId);
}

export async function canPublishWorkspaceItem(
  store: LocalStore,
  item: EncryptedItem,
  version: number,
  keys: Unlocked,
) {
  if (item.keyVersion !== version) return false;
  if ((await pendingDraftKeyVersion(store.revisions, item)) < version) return false;
  const oldAttachments = await store.attachments
    .where("[asset.vaultId+uploaded]")
    .equals([item.vaultId, 0])
    .filter(({ asset }) => asset.keyVersion < version)
    .toArray();
  if (!oldAttachments.length) return true;
  const value = JSON.stringify(await decryptItem(itemKey(keys, item), item));
  // Do not publish pages that refer to a held attachment.
  return oldAttachments.every(({ id }) => !value.includes(id));
}
