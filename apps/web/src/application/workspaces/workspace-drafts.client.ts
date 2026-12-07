import { decryptItem, itemKey, type Unlocked } from "@veylo/crypto";
import { type Attachment, type EncryptedItem, type Workspace } from "@veylo/shared";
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

type AttachmentRow = { id: string; asset: Attachment; uploaded: number };

export function workspaceDraftScope(
  workspace: Workspace | undefined,
  accountId: string | undefined,
) {
  if (!workspace || !requiresCurrentWorkspaceDrafts(workspace, accountId)) return;
  return JSON.stringify([
    workspace.id,
    workspace.keyVersion,
    workspace.membershipId,
    workspace.role,
  ]);
}

function heldAttachmentKey(id: string) {
  return `held-attachment:${id}`;
}

export async function holdWorkspaceAttachment(
  store: LocalStore,
  row: AttachmentRow,
  scope: string,
) {
  await store.meta.put({
    key: heldAttachmentKey(row.id),
    value: [scope, row.asset.keyVersion],
  });
}

export async function pendingWorkspaceAttachments(
  store: LocalStore,
  vaultId: string,
  scope?: string,
) {
  const rows = await store.attachments
    .where("[asset.vaultId+uploaded]")
    .equals([vaultId, 0])
    .toArray();
  if (scope === undefined) return rows;
  const holds = await store.meta.bulkGet(rows.map(({ id }) => heldAttachmentKey(id)));
  return rows.filter(
    (row, index) =>
      JSON.stringify(holds[index]?.value) !== JSON.stringify([scope, row.asset.keyVersion]),
  );
}

export async function hasPublishableWorkspaceDrafts(
  store: LocalStore,
  workspace: Workspace,
  accountId: string | undefined,
  keys: Unlocked,
) {
  const scope = workspaceDraftScope(workspace, accountId);
  if (scope === undefined) return store.hasPendingForVaults([workspace.id]);
  if ((await pendingWorkspaceAttachments(store, workspace.id, scope)).length) return true;
  for (const { item } of await store.queueByVault(workspace.id)) {
    if (await canPublishWorkspaceItem(store, item, workspace.keyVersion ?? 1, keys)) return true;
  }
  return false;
}
