import { decryptItem, itemKey, type Unlocked } from "@veylo/crypto";
import { type EncryptedItem, type Workspace } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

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
  // A later local edit must not make an unconfirmed draft from a previous membership publishable.
  const revisions = await store.revisions.where("itemId").equals(item.id).toArray();
  const confirmedOrder = revisions.reduce(
    (order, row) => (row.version === undefined ? order : Math.max(order, row.localOrder ?? 0)),
    0,
  );
  if (
    revisions.some(
      (row) =>
        row.version === undefined &&
        row.item.keyVersion < version &&
        (row.localOrder ?? 0) >= confirmedOrder,
    )
  ) {
    return false;
  }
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
