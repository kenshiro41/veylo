const fail = () => {
  throw new Error("Attachment storage failed");
};
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";
import {
  BACKUP_LIMIT_MIB,
  estimateBackupSize,
  readBackup,
  restoreMissing,
  writeBackup,
} from "@/application/backup/backup.client";
import { createItem } from "@veylo/core";
import {
  setupVault,
  generateRecoveryKey,
  encryptItem,
  encryptAttachment,
  createBackup,
  decryptAttachment,
  decryptItem,
  encode,
  itemKey,
} from "@veylo/crypto";
import { type Backup } from "@veylo/shared";
import { LocalStore, QUARANTINED_ATTACHMENT_PREFIX } from "@veylo/storage";
import { requireValue } from "../../../../../tests/fixtures/required";
import { deleteOwnedTestStore } from "../../../../../tests/fixtures/storage";
let initial: Awaited<ReturnType<typeof setupVault>>;
let data: Backup;
let db: LocalStore;
beforeAll(async () => {
  initial = await setupVault(generateRecoveryKey());
  initial.vakBytes.fill(0);
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const page = createItem();
  const item = await encryptItem(key, vault.id, 1, page.id, page);
  const asset = await encryptAttachment(key, vault.id, 1, new Uint8Array([1]));
  data = await createBackup(initial.bundle, initial.keys, [item], [asset]);
});
afterAll(() => initial.keys.clear());
beforeEach(async () => {
  db = new LocalStore(`backup-module-${crypto.randomUUID()}`);
  await db.open();
});
afterEach(async () => {
  await deleteOwnedTestStore(db);
});
it("prevents an incomplete backup while an accessible page has only its navigation cached", async () => {
  const item = data.items[0];
  const page = {
    id: item.id,
    vaultId: item.vaultId,
    keyVersion: item.keyVersion,
    deleted: false,
    navigation: item.wrappedKey,
  };
  await db.meta.put({
    key: `navigation:${page.vaultId}:${page.id}`,
    value: { page, cursor: 1, version: 1 },
  });
  const backup = () => writeBackup(db, initial.bundle, initial.keys, async () => fail());
  await expect(backup()).rejects.toThrow("ページ本文を同期してから");
  await db.items.put({ id: item.id, item, version: 1, localOrder: 0 });
  const verified = await readBackup(await backup(), initial.recoveryKey);
  expect(verified.backup.items).toEqual([item]);
});
it("authenticates backup content and adds only missing records on repeated restoration", async () => {
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey);
  await restoreMissing(db, verified.backup);
  const current = { ...data.items[0], revisionId: crypto.randomUUID() };
  await db.items.put({ id: current.id, item: current, version: 5, localOrder: 0 });
  await restoreMissing(db, verified.backup);
  expect((await db.items.get(current.id))?.item).toEqual(current);
  expect(await db.items.count()).toBe(1);
  expect(await db.queue.count()).toBe(1);
  expect(await db.revisions.count()).toBe(1);
  expect(await db.attachments.count()).toBe(1);
});
it("estimates a small backup and restores the page, its uncached attachment, and a cached attachment", async () => {
  const cached = data.attachments[0];
  const key = requireValue(initial.keys.get(cached.vaultId));
  const bytes = new Uint8Array([4, 5, 6]);
  const linked = await encryptAttachment(key, cached.vaultId, 1, bytes);
  const page = {
    ...createItem(),
    title: "Backup with an uncached attachment",
    blocks: [{ type: "paragraph", content: `#file=${linked.id}` }],
  };
  const item = await encryptItem(key, cached.vaultId, 1, page.id, page);
  await db.items.put({ id: item.id, item, version: 1, localOrder: 0 });
  await db.attachments.put({ id: cached.id, asset: cached, uploaded: 1 });
  const estimate = await estimateBackupSize(db);
  expect(estimate).toBe(item.content.data.length + cached.content.data.length);

  const text = await writeBackup(db, initial.bundle, initial.keys, async (id, vaultId) => {
    expect(id).toBe(linked.id);
    expect(vaultId).toBe(linked.vaultId);
    return linked;
  });
  expect(new TextEncoder().encode(text).length).toBeGreaterThan(estimate);
  const verified = await readBackup(text, initial.recoveryKey);
  const restored = new LocalStore(`backup-restore-${crypto.randomUUID()}`);
  try {
    await restoreMissing(restored, verified.backup);
    const restoredItem = requireValue(await restored.items.get(item.id)).item;
    expect(await decryptItem(itemKey(verified.keys, restoredItem), restoredItem)).toEqual(page);
    expect(await restored.attachments.count()).toBe(2);
    const restoredLinked = requireValue(await restored.attachments.get(linked.id)).asset;
    expect(await decryptAttachment(verified.keys, restoredLinked)).toEqual(bytes);
    const restoredCached = requireValue(await restored.attachments.get(cached.id)).asset;
    expect(await decryptAttachment(verified.keys, restoredCached)).toEqual(new Uint8Array([1]));
  } finally {
    await deleteOwnedTestStore(restored);
  }
});
it("estimates and rejects ten 5 MiB attachments without removing any cached records", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const bytes = new Uint8Array(5 * 1024 * 1024);
  const ids = [];
  for (let i = 0; i < 10; i++) {
    const asset = await encryptAttachment(key, vault.id, 1, bytes);
    await db.attachments.put({ id: asset.id, asset, uploaded: i % 2 });
    ids.push(asset.id);
  }
  const estimate = await estimateBackupSize(db);
  expect(estimate).toBe(69_905_280);
  expect(estimate).toBeGreaterThan(BACKUP_LIMIT_MIB * 1024 * 1024);
  await expect(writeBackup(db, initial.bundle, initial.keys, async () => fail())).rejects.toThrow(
    `暗号化バックアップは ${BACKUP_LIMIT_MIB} MiB までです`,
  );
  expect(await db.attachments.toCollection().primaryKeys()).toEqual(ids.toSorted());
  expect(await db.quarantinedAttachments()).toEqual([]);
}, 60_000);
it("exports and restores 1001 small attachments accumulated in the vault", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const assets = [];
  for (let i = 0; i < 1001; i++)
    assets.push(await encryptAttachment(key, vault.id, 1, new Uint8Array([i % 256])));
  await db.attachments.bulkPut(assets.map((asset) => ({ id: asset.id, asset, uploaded: 0 })));
  const text = await writeBackup(
    db,
    initial.bundle,
    initial.keys,
    async (id) => requireValue(await db.attachments.get(id)).asset,
  );
  expect(new TextEncoder().encode(text).length).toBeLessThan(64 * 1024 * 1024);
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toEqual(
    (await db.attachments.toArray()).map((row) => row.asset),
  );
  await db.attachments.clear();
  await restoreMissing(db, verified.backup);
  expect(await db.attachments.count()).toBe(1001);
  const restored = await db.attachments.bulkGet(assets.map((asset) => asset.id));
  expect(restored.map((row) => row?.asset)).toEqual(assets);
});
it("rolls back the whole restore if attachment storage fails", async () => {
  db.attachments.hook("creating", fail);
  try {
    await expect(restoreMissing(db, data)).rejects.toThrow("Attachment storage failed");
  } finally {
    db.attachments.hook("creating").unsubscribe(fail);
  }
  expect(await db.bundle()).toBeUndefined();
  for (const table of [db.items, db.queue, db.revisions, db.attachments])
    expect(await table.count()).toBe(0);
});
it("checks key compatibility again at commit time if the stored bundle has changed", async () => {
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey);
  await db.meta.put({ key: "bundle", value: { ...initial.bundle, id: crypto.randomUUID() } });
  await expect(restoreMissing(db, verified.backup)).rejects.toThrow("別の保管庫");
  expect(await db.items.count()).toBe(0);
  expect(await db.attachments.count()).toBe(0);
});
it("refuses to silently omit unrecoverable remote caches, recovers valid replacements, and preserves outbox rows", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([9, 8, 7]));
  const poisoned = { ...good, content: { ...good.content, data: encode(new Uint8Array(32)) } };
  const pending = await encryptAttachment(key, vault.id, 1, new Uint8Array([1, 2]));
  await db.attachments.put({ id: good.id, asset: poisoned, uploaded: 1 });
  await db.attachments.put({ id: pending.id, asset: pending, uploaded: 0 });

  await expect(writeBackup(db, initial.bundle, initial.keys, async () => poisoned)).rejects.toThrow(
    "認証",
  );
  expect(await db.attachments.get(good.id)).toBeUndefined();
  expect(await db.attachments.get(pending.id)).toEqual({
    id: pending.id,
    asset: pending,
    uploaded: 0,
  });
  expect(await db.quarantinedAttachments()).toMatchObject([
    { id: good.id, reason: "unauthenticated" },
  ]);

  const text = await writeBackup(db, initial.bundle, initial.keys, async (id) => {
    if (id === good.id) {
      await db.cacheAttachment(good);
      return good;
    }
    return requireValue(await db.attachments.get(id)).asset;
  });
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toHaveLength(2);
  expect(await db.quarantinedAttachments()).toEqual([]);
});
it("preserves unknown keyVersion attachments when backup fails and clears attachment quarantine on restore", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const future = await encryptAttachment(key, vault.id, 2, new Uint8Array([4, 5, 6]));
  await db.attachments.put({ id: future.id, asset: future, uploaded: 1 });
  await expect(writeBackup(db, initial.bundle, initial.keys, async () => fail())).rejects.toThrow(
    "鍵の更新",
  );
  expect(await db.attachments.get(future.id)).toEqual({
    id: future.id,
    asset: future,
    uploaded: 1,
  });
  expect(await db.quarantinedAttachments()).toEqual([]);

  await db.attachments.clear();
  const asset = data.attachments[0];
  await db.meta.put({
    key: `${QUARANTINED_ATTACHMENT_PREFIX}${asset.id}`,
    value: { id: asset.id, asset, reason: "corrupt", quarantinedAt: 1 },
  });
  await restoreMissing(db, data);
  expect(await db.quarantinedAttachments()).toEqual([]);
  expect((await db.attachments.get(asset.id))?.uploaded).toBe(0);
});
it("rejects pages referencing the same attachment across different vaults", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const otherId = crypto.randomUUID();
  const asset = await encryptAttachment(key, vault.id, 1, new Uint8Array([1]));
  const pageA = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `veylo-file:${asset.id}` }],
  };
  const pageB = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `#file=${asset.id}` }],
  };
  const itemA = await encryptItem(key, vault.id, 1, pageA.id, pageA);
  const itemB = await encryptItem(key, otherId, 1, pageB.id, pageB);
  await db.items.bulkPut([
    { id: itemA.id, item: itemA, version: 1, localOrder: 0 },
    { id: itemB.id, item: itemB, version: 1, localOrder: 0 },
  ]);
  const keys = new Map(initial.keys);
  keys.set(otherId, key);
  await expect(writeBackup(db, initial.bundle, keys, async () => asset)).rejects.toThrow(
    "保管庫が一致しません",
  );
});
it("quarantines schema-corrupt and non-OperationError attachments during backup recovery", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const good = await encryptAttachment(key, vault.id, 1, new Uint8Array([3, 4, 5]));
  const schemaInvalid = { id: good.id, vaultId: vault.id };
  const base64Invalid = { ...good, content: { ...good.content, data: "!!!" } };

  await db.table("attachments").put({
    id: good.id,
    asset: schemaInvalid,
    uploaded: 1,
  });
  await expect(
    writeBackup(db, initial.bundle, initial.keys, async () => base64Invalid),
  ).rejects.toThrow();
  expect(await db.quarantinedAttachments()).toMatchObject([{ id: good.id, reason: "corrupt" }]);

  const text = await writeBackup(db, initial.bundle, initial.keys, async () => good);
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toEqual([good]);
  expect(await db.quarantinedAttachments()).toEqual([]);
});
