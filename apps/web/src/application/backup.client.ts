import {
  type KeyBundle,
  type Backup,
  type Attachment,
  keyBundleSchema,
  workspaceSchema,
  navigationEventSchema,
} from "@veylo/shared";
import {
  type Unlocked,
  createBackup,
  verifyBackup,
  decryptItem,
  decryptAttachment,
  itemKey,
} from "@veylo/crypto";
import { type LocalStore, type LocalItem } from "@veylo/storage";
import { itemSchema } from "@veylo/core";
function assertCompatible(existing: KeyBundle | undefined, bundle: KeyBundle) {
  if (existing && existing.id !== bundle.id)
    throw new Error("別の保管庫への復元は新しいブラウザプロファイルで実行してください");
  if (existing && JSON.stringify(keyBundleSchema.parse(existing)) !== JSON.stringify(bundle))
    throw new Error(
      "既存の鍵とバックアップの鍵が異なります。空のブラウザプロファイルへ復元してください",
    );
}
async function assertBackupBodies(db: LocalStore, rows: LocalItem[], vaultIds: Set<string>) {
  const versions = new Map(rows.map(({ id, version }) => [id, version]));
  const navigation = await db.meta.where("key").startsWith("navigation:").toArray();
  for (const { value } of navigation) {
    const { page, version } = navigationEventSchema.parse(value);
    if (!vaultIds.has(page.vaultId)) continue;
    if ((versions.get(page.id) ?? 0) < version)
      throw new Error("ページ本文を同期してからバックアップを作成してください");
  }
}
export async function writeBackup(
  db: LocalStore,
  bundle: KeyBundle,
  keys: Unlocked,
  loadAttachment: (id: string) => Promise<Attachment>,
) {
  const rows = await db.items.toArray();
  const workspaces = workspaceSchema.array().parse((await db.meta.get("workspaces"))?.value ?? []);
  const vaultIds = new Set([
    ...bundle.vaults.map(({ id }) => id),
    ...workspaces.filter(({ revoked }) => !revoked).map(({ id }) => id),
  ]);
  await assertBackupBodies(db, rows, vaultIds);
  const ids = new Set<string>();
  for (const row of rows) {
    const content = JSON.stringify(await decryptItem(itemKey(keys, row.item), row.item));
    for (const match of content.matchAll(/(?:veylo-file:|#file=)([0-9a-f-]{36})/g))
      ids.add(match[1]);
  }
  for (const id of ids) await loadAttachment(id);
  const assets = (await db.attachments.toArray()).map((r) => r.asset);
  for (const asset of assets) (await decryptAttachment(keys, asset)).fill(0);
  const text = JSON.stringify(
    await createBackup(
      bundle,
      keys,
      rows.map((r) => r.item),
      assets,
      workspaces,
    ),
    null,
    2,
  );
  if (new TextEncoder().encode(text).length > 64 * 1024 * 1024)
    throw new Error("バックアップは64MBまでです。添付ファイルを整理してください");
  return text;
}
export async function readBackup(
  text: string,
  password: string,
  recovery: boolean,
  existing?: KeyBundle,
) {
  const { backup: data, keys: restoredKeys } = await verifyBackup(
    JSON.parse(text),
    password,
    recovery,
  );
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
    data.bundle.vaults.some((v) => v.id === vaultId && v.kind === "notes") ||
    !!data.workspaces?.some((w) => w.id === vaultId && w.access)
  );
}
async function validateBackupPages(data: Backup, keys: Unlocked) {
  const crdt = await import("./page-crdt.client");
  for (const item of data.items) {
    if (!isBackupPage(data, item.vaultId)) continue;
    const raw = await decryptItem(itemKey(keys, item), item);
    if (itemSchema.parse(raw).id !== item.id) throw new Error("バックアップの識別情報が不正です");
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
  const cached = workspaceSchema.array().parse((await db.meta.get("workspaces"))?.value ?? []);
  await db.meta.put({
    key: "workspaces",
    value: [...cached, ...workspaces.filter((w) => !cached.some((c) => c.id === w.id))],
  });
}
export async function restoreMissing(db: LocalStore, data: Backup) {
  await db.transaction(
    "rw",
    [db.meta, db.items, db.queue, db.revisions, db.attachments],
    async () => {
      const existing = await db.bundle();
      const userId = (await db.meta.get("userId"))?.value;
      if (userId && userId !== data.bundle.id)
        throw new Error(
          "このバックアップは別のアカウントのものです。新しいブラウザプロファイルで復元してください",
        );
      assertCompatible(existing, data.bundle);
      if (!existing) await db.meta.put({ key: "bundle", value: data.bundle });
      await restoreWorkspaces(db, data.workspaces);
      for (const item of data.items)
        if (!(await db.items.get(item.id))) {
          await db.items.put({ id: item.id, item, version: 0 });
          if (isBackupPage(data, item.vaultId))
            await db.queue.put({ id: item.revisionId, baseVersion: 0, item });
          await db.revisions.put({ id: item.revisionId, itemId: item.id, item });
        }
      for (const asset of data.attachments)
        if (!(await db.attachments.get(asset.id)))
          await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
    },
  );
}
