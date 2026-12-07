import { type Workspace } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export async function canPublishWorkspaceDrafts(
  store: LocalStore,
  workspace: Workspace | undefined,
  accountId: string | undefined,
) {
  if (!workspace) return true;
  if (workspace.role === "viewer" || workspace.rotationPending || workspace.revoked) return false;
  const version = workspace.keyVersion ?? 1;
  if (version === 1 || workspace.ownerId === accountId) return true;
  // Only the owner retains membership across a stop-sharing generation change.
  const [queue, attachments] = await Promise.all([
    store.queueByVault(workspace.id),
    store.attachments.where("[asset.vaultId+uploaded]").equals([workspace.id, 0]).toArray(),
  ]);
  return (
    queue.every(({ item }) => item.keyVersion >= version) &&
    attachments.every(({ asset }) => asset.keyVersion >= version)
  );
}
