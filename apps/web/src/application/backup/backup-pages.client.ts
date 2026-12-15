import { type Backup, type EncryptedItem, type Workspace } from "@veylo/shared";
import { type LocalStore, withHistoryOrder } from "@veylo/storage";

function isWritableBackupVault(data: Backup, workspaces: Workspace[], vaultId: string) {
  if (data.bundle.vaults.some((vault) => vault.id === vaultId && vault.kind === "notes")) {
    return true;
  }
  const workspace = workspaces.find((w) => w.id === vaultId && w.access);
  return Boolean(workspace && !workspace.revoked && workspace.role !== "viewer");
}

async function restoreConfirmedPage(
  db: LocalStore,
  item: EncryptedItem,
  entry: NonNullable<Backup["pendingPages"]>[number],
) {
  const { confirmed, baseVersion } = entry;
  if (!confirmed) return;
  await db.confirmRevision(confirmed.item, confirmed.version);
  if (confirmed.version > baseVersion && confirmed.item.revisionId !== item.revisionId) {
    await db.conflicts.put({
      id: item.id,
      local: item,
      remote: confirmed.item,
      version: confirmed.version,
    });
  }
}

type PendingBackupPage = NonNullable<Backup["pendingPages"]>[number];

function restoredRevision(
  item: EncryptedItem,
  entry: PendingBackupPage | undefined,
  version: number | undefined,
) {
  return withHistoryOrder({
    id: item.revisionId,
    itemId: item.id,
    item,
    version,
    baseVersion: entry?.baseVersion,
    ...(entry?.draftKeyVersion === undefined ? {} : { draftKeyVersion: entry.draftKeyVersion }),
    initialBaseVersion: entry
      ? entry.initialBaseVersion === undefined
        ? entry.baseVersion
        : entry.initialBaseVersion
      : null,
  });
}

function restoredReceivedVersion(
  item: EncryptedItem,
  entry: PendingBackupPage | undefined,
  version: number | undefined,
) {
  if (version !== undefined) return version;
  const confirmed = entry?.confirmed;
  return confirmed?.item.revisionId === item.revisionId ? confirmed.version : 0;
}

async function restorePageSnapshot(
  db: LocalStore,
  item: EncryptedItem,
  {
    entry,
    version,
    writable,
  }: {
    entry: PendingBackupPage | undefined;
    version: number | undefined;
    writable: boolean;
  },
) {
  const receivedVersion = restoredReceivedVersion(item, entry, version);
  await db.items.put({ id: item.id, item, version: receivedVersion, localOrder: 0 });
  if (entry || writable) {
    await db.queue.put({
      id: item.revisionId,
      baseVersion: Math.max(entry?.baseVersion ?? 0, receivedVersion),
      item,
    });
  }
  await db.revisions.put(restoredRevision(item, entry, version));
  if (entry?.confirmed) await restoreConfirmedPage(db, item, entry);
}

export async function restoreMissingPages(db: LocalStore, data: Backup, workspaces: Workspace[]) {
  const pending = new Map(data.pendingPages?.map((entry) => [entry.id, entry]));
  const confirmedVersions = new Map(
    data.confirmedVersions?.map(({ id, version }) => [id, version]),
  );
  for (const item of data.items) {
    if (await db.items.get(item.id)) continue;
    const entry = pending.get(item.revisionId);
    const version = confirmedVersions.get(item.revisionId);
    await restorePageSnapshot(db, item, {
      entry,
      version,
      writable: isWritableBackupVault(data, workspaces, item.vaultId),
    });
  }
}
