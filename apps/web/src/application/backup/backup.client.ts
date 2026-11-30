import * as v from "valibot";
import { assertNoUnappliedKeyState } from "@/application/account/key-state.client";
import {
  isQuarantinableAttachmentFailure,
  verifyAttachment,
} from "@/application/attachments/attachment-validation.client";
import {
  PENDING_ROTATION_KEY,
  parsePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { ApiError } from "@veylo/api-client";
import { itemSchema } from "@veylo/core";
import { type Unlocked, createBackup, verifyBackup, decryptItem, itemKey } from "@veylo/crypto";
import {
  type KeyBundle,
  type Backup,
  type Attachment,
  type EncryptedItem,
  type Mutation,
  type Workspace,
  isRecord,
  keyBundleSchema,
  workspaceSchema,
  navigationEventSchema,
} from "@veylo/shared";
import {
  type LocalStore,
  type LocalItem,
  QUARANTINED_ATTACHMENT_PREFIX,
  withHistoryOrder,
  latestConfirmedRevision,
} from "@veylo/storage";

export const BACKUP_LIMIT_MIB = 64;

export function assertBackupSize(bytes: number) {
  if (bytes > BACKUP_LIMIT_MIB * 1024 * 1024)
    throw new Error(`暗号化バックアップは ${BACKUP_LIMIT_MIB} MiB までです`);
}

function ciphertextBytes(record: { content?: { data?: unknown } } | undefined) {
  const data = record?.content?.data;
  return typeof data === "string" ? data.length : 0;
}

export function estimateBackupSize(db: LocalStore) {
  return db.transaction("r", [db.items, db.attachments], async () => {
    let bytes = 0;
    await db.items.each(({ item }) => {
      bytes += ciphertextBytes(item);
    });
    await db.attachments.each(({ asset }) => {
      bytes += ciphertextBytes(asset);
    });
    return bytes;
  });
}

function assertCompatible(existing: KeyBundle | undefined, bundle: KeyBundle) {
  if (existing && existing.id !== bundle.id)
    throw new Error("別の保管庫への復元は新しいブラウザプロファイルで実行してください");
  if (existing && JSON.stringify(v.parse(keyBundleSchema, existing)) !== JSON.stringify(bundle))
    throw new Error(
      "既存の鍵とバックアップの鍵が異なります。空のブラウザプロファイルへ復元してください",
    );
}
async function assertBackupBodies(db: LocalStore, rows: LocalItem[], vaultIds: Set<string>) {
  const versions = new Map(rows.map(({ id, version }) => [id, version]));
  const navigation = await db.meta.where("key").startsWith("navigation:").toArray();
  for (const { value } of navigation) {
    const { page, version } = v.parse(navigationEventSchema, value);
    if (!vaultIds.has(page.vaultId)) continue;
    if ((versions.get(page.id) ?? 0) < version)
      throw new Error("ページ本文を同期してからバックアップを作成してください");
  }
}
async function collectReferencedAttachments(
  items: EncryptedItem[],
  keys: Unlocked,
  activeVaultIds: ReadonlySet<string>,
) {
  const referenced = new Set<string>();
  for (const item of items) {
    if (item.deleted || !activeVaultIds.has(item.vaultId)) continue;
    const content = JSON.stringify(await decryptItem(itemKey(keys, item), item));
    for (const match of content.matchAll(/(?:veylo-file:|#file=)([0-9a-f-]{36})/g)) {
      referenced.add(match[1]);
    }
  }
  return referenced;
}
type BackupAttachmentContext = {
  db: LocalStore;
  keys: Unlocked;
  knownVaults: ReadonlySet<string>;
  referenced: ReadonlySet<string>;
  loadAttachment: (id: string, expectedVaultId?: string) => Promise<Attachment>;
};
async function recoverBackupAttachment(id: string, context: BackupAttachmentContext) {
  const fresh = await context.loadAttachment(id);
  const recheck = await verifyAttachment(id, fresh, {
    keys: context.keys,
    knownVaults: context.knownVaults,
  });
  if (!recheck.ok) throw recheck.error;
  recheck.bytes.fill(0);
  await context.db.cacheAttachment(recheck.asset);
  return recheck.asset;
}
function isIgnorableMissingAttachmentError(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status === 404 &&
    isRecord(error.data) &&
    error.data.error === "ATTACHMENT_NOT_FOUND"
  );
}
async function collectCachedAttachments(
  context: BackupAttachmentContext,
  assets: Attachment[],
  collected: Set<string>,
) {
  for (const row of await context.db.attachments.toArray()) {
    const check = await verifyAttachment(row.id, row.asset, {
      keys: context.keys,
      knownVaults: context.knownVaults,
    });
    if (check.ok) {
      check.bytes.fill(0);
      assets.push(check.asset);
      collected.add(row.id);
      continue;
    }
    if (row.uploaded !== 1 || !isQuarantinableAttachmentFailure(check.kind)) throw check.error;
    await context.db.quarantineAttachment(row.id, row.asset, check.kind);
    assets.push(await recoverBackupAttachment(row.id, context));
    collected.add(row.id);
  }
}
async function collectReferencedBackupAttachments(
  context: BackupAttachmentContext,
  assets: Attachment[],
  collected: Set<string>,
) {
  let skippedAttachments = 0;
  for (const id of context.referenced) {
    if (collected.has(id)) continue;
    try {
      assets.push(await recoverBackupAttachment(id, context));
      collected.add(id);
    } catch (error) {
      if (isIgnorableMissingAttachmentError(error)) {
        skippedAttachments++;
        continue;
      }
      throw error;
    }
  }
  return skippedAttachments;
}
async function collectBackupAttachments(context: BackupAttachmentContext) {
  const assets: Attachment[] = [];
  const collected = new Set<string>();
  await collectCachedAttachments(context, assets, collected);
  for (const entry of await context.db.quarantinedAttachments()) {
    if (collected.has(entry.id)) continue;
    assets.push(await recoverBackupAttachment(entry.id, context));
    collected.add(entry.id);
  }
  const skippedAttachments = await collectReferencedBackupAttachments(context, assets, collected);
  return { assets, skippedAttachments };
}
async function backupPendingPage(
  db: LocalStore,
  { id, baseVersion, item }: Mutation,
  itemsById: ReadonlyMap<string, EncryptedItem>,
): Promise<NonNullable<Backup["pendingPages"]>[number]> {
  const current = itemsById.get(item.id);
  if (current?.revisionId !== id || JSON.stringify(current) !== JSON.stringify(item))
    throw new Error("未送信ページと保存済みページが一致しません");
  const [confirmed, revision] = await Promise.all([
    latestConfirmedRevision(db.revisions, item),
    db.revisions.get(id),
  ]);
  return {
    id,
    baseVersion,
    initialBaseVersion:
      revision?.initialBaseVersion === undefined
        ? revision?.baseVersion === undefined
          ? null
          : 0
        : revision.initialBaseVersion,
    ...(confirmed?.version !== undefined
      ? { confirmed: { item: confirmed.item, version: confirmed.version } }
      : {}),
  };
}

async function readBackupSnapshot(db: LocalStore) {
  return db.transaction("r", [db.items, db.queue, db.meta, db.revisions], async () => {
    const [rows, queue, cachedWorkspaces] = await Promise.all([
      db.items.toArray(),
      db.queue.toArray(),
      db.meta.get("workspaces"),
    ]);
    const workspaces = v.parse(v.array(workspaceSchema), cachedWorkspaces?.value ?? []);
    const itemsById = new Map(rows.map(({ id, item }) => [id, item]));
    const pendingPages = await Promise.all(
      queue.map((mutation) => backupPendingPage(db, mutation, itemsById)),
    );
    const pendingIds = new Set(queue.map(({ id }) => id));
    const revisions = await db.revisions.bulkGet(
      rows.map(({ item }) => item.revisionId).filter((id) => !pendingIds.has(id)),
    );
    const confirmedVersions = revisions.flatMap((revision) =>
      revision?.version === undefined ? [] : [{ id: revision.id, version: revision.version }],
    );
    return { rows, workspaces, pendingPages, confirmedVersions };
  });
}

export async function writeBackup(
  db: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  loadAttachment: (id: string, expectedVaultId?: string) => Promise<Attachment>,
) {
  const { rows, workspaces, pendingPages, confirmedVersions } = await readBackupSnapshot(db);
  const activeVaultIds = new Set([
    ...bundle.vaults.map(({ id }) => id),
    ...workspaces.filter(({ revoked }) => !revoked).map(({ id }) => id),
  ]);
  const knownVaultIds = new Set([
    ...bundle.vaults.map(({ id }) => id),
    ...workspaces.filter(({ access }) => access).map(({ id }) => id),
  ]);
  await assertBackupBodies(db, rows, activeVaultIds);
  const items = rows.map(({ item }) => item);
  const snapshots = pendingPages.flatMap(({ confirmed }) => (confirmed ? [confirmed.item] : []));
  const referenced = await collectReferencedAttachments(
    [...items, ...snapshots],
    keys,
    activeVaultIds,
  );
  const { assets, skippedAttachments } = await collectBackupAttachments({
    db,
    keys,
    knownVaults: knownVaultIds,
    referenced,
    loadAttachment,
  });
  // Base64url payloads alone can exceed the cap before manifest hashing or JSON serialization.
  const itemBytes = [...items, ...snapshots].reduce((sum, item) => sum + ciphertextBytes(item), 0);
  assertBackupSize(assets.reduce((sum, asset) => sum + ciphertextBytes(asset), itemBytes));
  const text = JSON.stringify(
    await createBackup(bundle, keys, items, assets, workspaces, pendingPages, confirmedVersions),
    null,
    2,
  );
  assertBackupSize(new TextEncoder().encode(text).length);
  return { text, skippedAttachments };
}
export async function readBackup(text: string, recoveryKey: string, existing?: KeyBundle) {
  const { backup: data, keys: restoredKeys } = await verifyBackup(JSON.parse(text), recoveryKey);
  try {
    assertCompatible(existing, data.bundle);
    await validateBackupPages(data, restoredKeys);
    return { backup: data, keys: restoredKeys };
  } catch (error) {
    restoredKeys.clear();
    throw error;
  }
}
function isBackupPage(data: Backup, vaultId: string) {
  return (
    data.bundle.vaults.some((vault) => vault.id === vaultId && vault.kind === "notes") ||
    !!data.workspaces?.some((w) => w.id === vaultId && w.access)
  );
}
function isWritableBackupVault(data: Backup, workspaces: Workspace[], vaultId: string) {
  if (data.bundle.vaults.some((vault) => vault.id === vaultId && vault.kind === "notes"))
    return true;
  const workspace = workspaces.find((w) => w.id === vaultId && w.access);
  return Boolean(workspace && !workspace.revoked && workspace.role !== "viewer");
}
async function validateBackupPages(data: Backup, keys: Unlocked) {
  const crdt = await import("@/application/pages/page-crdt.client");
  const snapshots =
    data.pendingPages?.flatMap(({ confirmed }) => (confirmed ? [confirmed.item] : [])) ?? [];
  for (const item of [...data.items, ...snapshots]) {
    if (!isBackupPage(data, item.vaultId)) continue;
    const raw = await decryptItem(itemKey(keys, item), item);
    if (v.parse(itemSchema, raw).id !== item.id)
      throw new Error("バックアップの識別情報が不正です");
    const document = crdt.loadPage(raw, item.revisionId, item.deleted);
    try {
      if (crdt.pageDeleted(document) !== item.deleted)
        throw new Error("CRDT の削除状態が一致しません");
    } finally {
      document.doc.destroy();
    }
  }
}
async function restoreWorkspaces(db: LocalStore, workspaces: Backup["workspaces"]) {
  const cached = v.parse(v.array(workspaceSchema), (await db.meta.get("workspaces"))?.value ?? []);
  if (!workspaces) return cached;
  const merged = [...cached, ...workspaces.filter((w) => !cached.some((c) => c.id === w.id))];
  await db.meta.put({ key: "workspaces", value: merged });
  return merged;
}
async function assertRestoreTargetMeta(db: LocalStore, bundle: KeyBundle) {
  const existing = await db.bundle();
  assertNoUnappliedKeyState({
    pendingKeys: (await db.meta.get("pendingKeys"))?.value,
    pendingRotation: parsePendingRotation((await db.meta.get(PENDING_ROTATION_KEY))?.value),
  });
  const userId = (await db.meta.get("userId"))?.value;
  if (userId && userId !== bundle.id)
    throw new Error(
      "このバックアップは別のアカウントのものです。新しいブラウザプロファイルで復元してください",
    );
  assertCompatible(existing, bundle);
  if (!existing) await db.meta.put({ key: "bundle", value: bundle });
}
async function restoreConfirmedPage(
  db: LocalStore,
  item: EncryptedItem,
  entry: NonNullable<Backup["pendingPages"]>[number],
) {
  const { confirmed, baseVersion } = entry;
  if (!confirmed) return;
  await db.confirmRevision(confirmed.item, confirmed.version);
  if (confirmed.version > baseVersion && confirmed.item.revisionId !== item.revisionId)
    await db.conflicts.put({
      id: item.id,
      local: item,
      remote: confirmed.item,
      version: confirmed.version,
    });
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
  if (entry || writable)
    await db.queue.put({
      id: item.revisionId,
      baseVersion: Math.max(entry?.baseVersion ?? 0, receivedVersion),
      item,
    });
  await db.revisions.put(restoredRevision(item, entry, version));
  if (entry?.confirmed) await restoreConfirmedPage(db, item, entry);
}

async function restoreMissingPages(db: LocalStore, data: Backup, workspaces: Workspace[]) {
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

export async function restoreMissing(db: LocalStore, data: Backup) {
  await db.transaction(
    "rw",
    [db.meta, db.items, db.queue, db.revisions, db.attachments, db.conflicts],
    async () => {
      await assertRestoreTargetMeta(db, data.bundle);
      const workspaces = await restoreWorkspaces(db, data.workspaces);
      await restoreMissingPages(db, data, workspaces);
      for (const asset of data.attachments)
        if (!(await db.attachments.get(asset.id))) {
          await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
          await db.meta.delete(`${QUARANTINED_ATTACHMENT_PREFIX}${asset.id}`);
        }
    },
  );
}
