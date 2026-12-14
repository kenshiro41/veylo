import { decryptItem, itemKey, type Unlocked } from "@veylo/crypto";
import { type Attachment, type EncryptedItem, type Workspace } from "@veylo/shared";
import { type LocalStore, pendingDraftKeyVersion } from "@veylo/storage";

export function workspaceAllowsWrites(workspace: Workspace | undefined) {
  return !(
    workspace &&
    (workspace.role === "viewer" ||
      workspace.rotationPending ||
      workspace.revoked ||
      workspace.keyPending)
  );
}

export function workspaceDraftFloor(
  workspace: Workspace | undefined,
  accountId: string | undefined,
) {
  if (!workspace || workspace.ownerId === accountId) return 1;
  return workspace.joinedKeyVersion ?? workspace.keyVersion ?? 1;
}

export function requiresCurrentWorkspaceDrafts(
  workspace: Workspace | undefined,
  accountId: string | undefined,
) {
  return workspaceDraftFloor(workspace, accountId) > 1;
}

export async function canPublishWorkspaceItem(
  store: LocalStore,
  item: EncryptedItem,
  keys: Unlocked,
  target: number | { version: number; floor?: number },
) {
  const version = typeof target === "number" ? target : target.version;
  const floor = typeof target === "number" ? version : (target.floor ?? version);
  if (item.keyVersion !== version) return false;
  if ((await pendingDraftKeyVersion(store.revisions, item)) < floor) return false;
  const oldAttachments = await store.attachments
    .where("[asset.vaultId+uploaded]")
    .equals([item.vaultId, 0])
    .filter(({ asset }) => asset.keyVersion < floor)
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
  const floor = workspaceDraftFloor(workspace, accountId);
  if (!workspace || floor <= 1) return;
  return JSON.stringify([workspace.id, floor, workspace.membershipId, workspace.role]);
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
  const floor = workspaceDraftFloor(workspace, accountId);
  const version = workspace.keyVersion ?? 1;
  for (const { item } of await store.queueByVault(workspace.id)) {
    if (await canPublishWorkspaceItem(store, item, keys, { version, floor })) {
      return true;
    }
  }
  return false;
}
