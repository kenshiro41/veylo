import * as v from "valibot";
import { assertNoUnappliedKeyState } from "@/application/account/remote-key-merge.client";
import {
  isQuarantinableAttachmentFailure,
  verifyAttachment,
} from "@/application/attachments/attachment-validation.client";
import {
  PENDING_ROTATION_KEY,
  parsePendingRotation,
} from "@/application/lifecycle/pending-rotation.client";
import { itemSchema } from "@veylo/core";
import { type Unlocked, createBackup, verifyBackup, decryptItem, itemKey } from "@veylo/crypto";
import {
  type KeyBundle,
  type Backup,
  type Attachment,
  keyBundleSchema,
  workspaceSchema,
  navigationEventSchema,
} from "@veylo/shared";
import {
  type LocalStore,
  type LocalItem,
  QUARANTINED_ATTACHMENT_PREFIX,
  withHistoryOrder,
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
async function collectReferencedAttachments(rows: LocalItem[], keys: Unlocked) {
  const referenced = new Map<string, string>();
  for (const row of rows) {
    const content = JSON.stringify(await decryptItem(itemKey(keys, row.item), row.item));
    for (const match of content.matchAll(/(?:veylo-file:|#file=)([0-9a-f-]{36})/g)) {
      const existing = referenced.get(match[1]);
      if (existing && existing !== row.item.vaultId)
        throw new Error("添付ファイルの保管庫が一致しません");
      referenced.set(match[1], row.item.vaultId);
    }
  }
  return referenced;
}
type BackupAttachmentContext = {
  db: LocalStore;
  keys: Unlocked;
  knownVaults: ReadonlySet<string>;
  referenced: ReadonlyMap<string, string>;
  loadAttachment: (id: string, expectedVaultId?: string) => Promise<Attachment>;
};
async function recoverBackupAttachment(id: string, context: BackupAttachmentContext) {
  const expectedVaultId = context.referenced.get(id);
  const fresh = await context.loadAttachment(id, expectedVaultId);
  const recheck = await verifyAttachment(id, fresh, {
    keys: context.keys,
    knownVaults: context.knownVaults,
    expectedVaultId,
  });
  if (!recheck.ok) throw recheck.error;
  recheck.bytes.fill(0);
  await context.db.cacheAttachment(recheck.asset);
  return recheck.asset;
}
async function collectBackupAttachments(context: BackupAttachmentContext) {
  const assets: Attachment[] = [];
  const collected = new Set<string>();
  for (const row of await context.db.attachments.toArray()) {
    const check = await verifyAttachment(row.id, row.asset, {
      keys: context.keys,
      knownVaults: context.knownVaults,
      expectedVaultId: context.referenced.get(row.id),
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
  for (const entry of await context.db.quarantinedAttachments()) {
    if (collected.has(entry.id)) continue;
    assets.push(await recoverBackupAttachment(entry.id, context));
    collected.add(entry.id);
  }
  for (const id of context.referenced.keys()) {
    if (!collected.has(id)) assets.push(await recoverBackupAttachment(id, context));
  }
  return assets;
}
export async function writeBackup(
  db: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  loadAttachment: (id: string, expectedVaultId?: string) => Promise<Attachment>,
) {
  const rows = await db.items.toArray();
  const workspaces = v.parse(
    v.array(workspaceSchema),
    (await db.meta.get("workspaces"))?.value ?? [],
  );
  const activeVaultIds = new Set([
    ...bundle.vaults.map(({ id }) => id),
    ...workspaces.filter(({ revoked }) => !revoked).map(({ id }) => id),
  ]);
  const knownVaultIds = new Set([
    ...bundle.vaults.map(({ id }) => id),
    ...workspaces.filter(({ access }) => access).map(({ id }) => id),
  ]);
  await assertBackupBodies(db, rows, activeVaultIds);
  const referenced = await collectReferencedAttachments(rows, keys);
  const assets = await collectBackupAttachments({
    db,
    keys,
    knownVaults: knownVaultIds,
    referenced,
    loadAttachment,
  });
  const items = rows.map(({ item }) => item);
  // Base64url payloads alone can exceed the cap before manifest hashing or JSON serialization.
  const itemBytes = items.reduce((sum, item) => sum + ciphertextBytes(item), 0);
  assertBackupSize(assets.reduce((sum, asset) => sum + ciphertextBytes(asset), itemBytes));
  const text = JSON.stringify(await createBackup(bundle, keys, items, assets, workspaces), null, 2);
  assertBackupSize(new TextEncoder().encode(text).length);
  return text;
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
async function validateBackupPages(data: Backup, keys: Unlocked) {
  const crdt = await import("@/application/pages/page-crdt.client");
  for (const item of data.items) {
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
  if (!workspaces) return;
  const cached = v.parse(v.array(workspaceSchema), (await db.meta.get("workspaces"))?.value ?? []);
  await db.meta.put({
    key: "workspaces",
    value: [...cached, ...workspaces.filter((w) => !cached.some((c) => c.id === w.id))],
  });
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
export async function restoreMissing(db: LocalStore, data: Backup) {
  await db.transaction(
    "rw",
    [db.meta, db.items, db.queue, db.revisions, db.attachments],
    async () => {
      await assertRestoreTargetMeta(db, data.bundle);
      await restoreWorkspaces(db, data.workspaces);
      for (const item of data.items)
        if (!(await db.items.get(item.id))) {
          await db.items.put({ id: item.id, item, version: 0, localOrder: 0 });
          if (isBackupPage(data, item.vaultId))
            await db.queue.put({ id: item.revisionId, baseVersion: 0, item });
          await db.revisions.put(withHistoryOrder({ id: item.revisionId, itemId: item.id, item }));
        }
      for (const asset of data.attachments)
        if (!(await db.attachments.get(asset.id))) {
          await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
          await db.meta.delete(`${QUARANTINED_ATTACHMENT_PREFIX}${asset.id}`);
        }
    },
  );
}
