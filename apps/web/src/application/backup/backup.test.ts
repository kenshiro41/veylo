const fail = () => {
  throw new Error("Attachment storage failed");
};
import * as v from "valibot";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vite-plus/test";
import {
  BACKUP_LIMIT_MIB,
  estimateBackupSize,
  readBackup,
  restoreMissing,
  writeBackup,
} from "@/application/backup/backup.client";
import { readKeyHistory, writeKeyHistory } from "@/application/key-history.client";
import { ApiError } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import {
  sealBackup,
  setupVault,
  generateRecoveryKey,
  encryptItem,
  encryptAttachment,
  createBackup,
  decryptAttachment,
  decryptItem,
  encode,
  itemKey,
  newWorkspace,
  rotateWorkspace,
  unlockWorkspaces,
  wrapWorkspaceKey,
} from "@veylo/crypto";
import { type Backup, workspaceSchema } from "@veylo/shared";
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
beforeEach(async () => {
  db = new LocalStore(`backup-module-${crypto.randomUUID()}`);
  await db.open();
});
afterEach(async () => {
  await deleteOwnedTestStore(db);
});
afterAll(() => initial.keys.clear());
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
  const backup = () =>
    writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async () => fail(),
    );
  await expect(backup()).rejects.toThrow("ページ本文を同期してから");
  await db.items.put({ id: item.id, item, version: 1, localOrder: 0 });
  const verified = await readBackup((await backup()).text, initial.recoveryKey);
  expect(verified.backup.items).toStrictEqual([item]);
});
it("authenticates backup content and adds only missing records on repeated restoration", async () => {
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey);
  await restoreMissing(db, verified.backup, verified.keys);
  const current = { ...data.items[0], revisionId: crypto.randomUUID() };
  await db.items.put({ id: current.id, item: current, version: 5, localOrder: 0 });
  await restoreMissing(db, verified.backup, verified.keys);
  expect((await db.items.get(current.id))?.item).toStrictEqual(current);
  expect(await db.items.count()).toBe(1);
  expect(await db.queue.count()).toBe(1);
  expect(await db.revisions.count()).toBe(1);
  expect(await db.attachments.count()).toBe(1);
});
it("restores a newer shared history only where its committed descriptor can be stored", async () => {
  const id = crypto.randomUUID();
  const raw = crypto.getRandomValues(new Uint8Array(32 * 101));
  const legacy = {
    id,
    ownerId: initial.bundle.id,
    keyVersion: 101,
    metadata: null,
    access: await wrapWorkspaceKey(initial.bundle, initial.keys, id, raw),
  };
  raw.fill(0);
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [legacy]);
  const migrated = await rotateWorkspace(initial.bundle, keys, legacy);
  const root = requireValue(migrated.history);
  await unlockWorkspaces(keys, initial.bundle, [migrated]);
  const updated = await rotateWorkspace(initial.bundle, keys, migrated);
  const fork = await rotateWorkspace(initial.bundle, keys, migrated);
  await unlockWorkspaces(keys, initial.bundle, [updated], async () => root);
  const latestKey = itemKey(keys, { vaultId: id, keyVersion: 103 });
  const page = { ...createItem(), title: "Restored after shared key migration" };
  const item = await encryptItem(latestKey, id, 103, page.id, page);
  const asset = await encryptAttachment(latestKey, id, 103, new Uint8Array([6, 2]));
  const backup = await createBackup(
    initial.bundle,
    keys,
    [item],
    [asset],
    [updated],
    undefined,
    undefined,
    [root],
  );
  const verified = await readBackup(JSON.stringify(backup), initial.recoveryKey);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  for (const existing of [legacy, fork]) {
    await db.meta.put({ key: "workspaces", value: [existing] });
    await expect(restoreMissing(db, verified.backup, verified.keys)).rejects.toThrow(
      "空のブラウザプロファイル",
    );
    expect((await db.meta.get("workspaces"))?.value).toStrictEqual([existing]);
    expect(await db.items.count()).toBe(0);
    expect(await db.attachments.count()).toBe(0);
    expect(await db.queue.count()).toBe(0);
    expect(await readKeyHistory(db)(id, root.head)).toBeUndefined();
  }
  // A locally authenticated descendant of a different 103-generation fork must
  // not accept the archive, even though its generation is newer.
  await unlockWorkspaces(keys, initial.bundle, [fork], async () => root);
  const forkDescendant = await rotateWorkspace(initial.bundle, keys, fork);
  await db.meta.put({ key: "workspaces", value: [forkDescendant] });
  await writeKeyHistory(db, [root, requireValue(fork.history)]);
  const before = await db.meta.toArray();
  await expect(restoreMissing(db, verified.backup, verified.keys)).rejects.toThrow(
    "空のブラウザプロファイル",
  );
  expect(await db.meta.toArray()).toStrictEqual(before);
  for (const table of [db.items, db.attachments, db.queue, db.revisions, db.conflicts]) {
    expect(await table.count()).toBe(0);
  }

  // The same archive is valid when generation 103 is an authenticated ancestor.
  await unlockWorkspaces(keys, initial.bundle, [updated], async () => root);
  const descendant = await rotateWorkspace(initial.bundle, keys, updated);
  await db.meta.put({ key: "workspaces", value: [descendant] });
  await writeKeyHistory(db, [root, requireValue(updated.history)]);
  await restoreMissing(db, verified.backup, verified.keys);
  expect((await db.meta.get("workspaces"))?.value).toStrictEqual([descendant]);
  const targetKeys = new Map(initial.keys);
  await unlockWorkspaces(targetKeys, initial.bundle, [descendant], readKeyHistory(db));
  const restoredItem = requireValue(await db.items.get(page.id)).item;
  expect(await decryptItem(itemKey(targetKeys, restoredItem), restoredItem)).toStrictEqual(page);
  expect(
    await decryptAttachment(targetKeys, requireValue(await db.attachments.get(asset.id)).asset),
  ).toStrictEqual(new Uint8Array([6, 2]));
  expect(await db.queue.count()).toBe(1);
  targetKeys.clear();

  const empty = new LocalStore(`backup-history-${crypto.randomUUID()}`);
  try {
    await restoreMissing(empty, verified.backup, verified.keys);
    const reopened = new Map(initial.keys);
    const workspaces = v.parse(
      v.array(workspaceSchema),
      (await empty.meta.get("workspaces"))?.value,
    );
    await unlockWorkspaces(reopened, initial.bundle, workspaces, readKeyHistory(empty));
    const restored = requireValue(await empty.items.get(page.id)).item;
    expect(await decryptItem(itemKey(reopened, restored), restored)).toStrictEqual(page);
    expect(
      await decryptAttachment(reopened, requireValue(await empty.attachments.get(asset.id)).asset),
    ).toStrictEqual(new Uint8Array([6, 2]));
  } finally {
    await deleteOwnedTestStore(empty);
  }
});
it("checks actual legacy VMKs for same-generation and older shared backups", async () => {
  const shared = await newWorkspace(initial.bundle, initial.keys, "Legacy");
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [shared]);
  const archived = await rotateWorkspace(initial.bundle, keys, shared);
  const fork = await rotateWorkspace(initial.bundle, keys, shared);
  await unlockWorkspaces(keys, initial.bundle, [archived]);
  const key = itemKey(keys, { vaultId: shared.id, keyVersion: 2 });
  const page = createItem();
  const item = await encryptItem(key, shared.id, 2, page.id, page);
  const asset = await encryptAttachment(key, shared.id, 2, new Uint8Array([3]));
  const backup = await createBackup(initial.bundle, keys, [item], [asset], [archived]);
  const verified = await readBackup(JSON.stringify(backup), initial.recoveryKey);

  await unlockWorkspaces(keys, initial.bundle, [fork]);
  const forkDescendant = await rotateWorkspace(initial.bundle, keys, fork);
  await db.meta.put({ key: "bundle", value: initial.bundle });
  for (const existing of [fork, forkDescendant]) {
    await db.meta.put({ key: "workspaces", value: [existing] });
    const before = await db.meta.toArray();
    await expect(restoreMissing(db, verified.backup, verified.keys)).rejects.toThrow(
      "空のブラウザプロファイル",
    );
    expect(await db.meta.toArray()).toStrictEqual(before);
    for (const table of [db.items, db.attachments, db.queue, db.revisions, db.conflicts]) {
      expect(await table.count()).toBe(0);
    }
  }

  await unlockWorkspaces(keys, initial.bundle, [archived]);
  const descendant = await rotateWorkspace(initial.bundle, keys, archived);
  await db.meta.put({ key: "workspaces", value: [descendant] });
  await restoreMissing(db, verified.backup, verified.keys);
  expect((await db.meta.get("workspaces"))?.value).toStrictEqual([descendant]);
  await unlockWorkspaces(keys, initial.bundle, [descendant]);
  const restoredItem = requireValue(await db.items.get(page.id)).item;
  expect(await decryptItem(itemKey(keys, restoredItem), restoredItem)).toStrictEqual(page);
  expect(
    await decryptAttachment(keys, requireValue(await db.attachments.get(asset.id)).asset),
  ).toStrictEqual(new Uint8Array([3]));
  keys.clear();
  verified.keys.clear();
});
it.for([false, true])(
  "backs up cached and uncached attachments with deleted=%s",
  async (deleted) => {
    const cached = data.attachments[0];
    const key = requireValue(initial.keys.get(cached.vaultId));
    const bytes = new Uint8Array([4, 5, 6]);
    const linked = await encryptAttachment(key, cached.vaultId, 1, bytes);
    const page = {
      ...createItem(),
      title: "Backup with an uncached attachment",
      blocks: [{ type: "paragraph", content: `#file=${linked.id}` }],
    };
    const item = await encryptItem(key, cached.vaultId, 1, page.id, page, deleted);
    await db.items.put({ id: item.id, item, version: 1, localOrder: 0 });
    await db.attachments.put({ id: cached.id, asset: cached, uploaded: 1 });
    const estimate = await estimateBackupSize(db);
    expect(estimate).toBe(item.content.data.length + cached.content.data.length);

    const { text } = await writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async (id) => {
        expect(id).toBe(linked.id);
        return linked;
      },
    );
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(estimate);
    const verified = await readBackup(text, initial.recoveryKey);
    const restored = new LocalStore(`backup-restore-${crypto.randomUUID()}`);
    try {
      await restoreMissing(restored, verified.backup, verified.keys);
      const restoredItem = requireValue(await restored.items.get(item.id)).item;
      expect(restoredItem.deleted).toBe(deleted);
      expect(await decryptItem(itemKey(verified.keys, restoredItem), restoredItem)).toStrictEqual(
        page,
      );
      expect(await restored.attachments.count()).toBe(2);
      const restoredLinked = requireValue(await restored.attachments.get(linked.id)).asset;
      expect(await decryptAttachment(verified.keys, restoredLinked)).toStrictEqual(bytes);
      const restoredCached = requireValue(await restored.attachments.get(cached.id)).asset;
      expect(await decryptAttachment(verified.keys, restoredCached)).toStrictEqual(
        new Uint8Array([1]),
      );
    } finally {
      await deleteOwnedTestStore(restored);
    }
  },
);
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
  await expect(
    writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async () => fail(),
    ),
  ).rejects.toThrow(`暗号化バックアップは ${BACKUP_LIMIT_MIB} MiB までです`);
  expect(await db.attachments.toCollection().primaryKeys()).toStrictEqual(ids.toSorted());
  expect(await db.quarantinedAttachments()).toStrictEqual([]);
}, 60_000);
it("exports and restores 1001 small attachments accumulated in the vault", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const assets = [];
  for (let i = 0; i < 1001; i++) {
    assets.push(await encryptAttachment(key, vault.id, 1, new Uint8Array([i % 256])));
  }
  await db.attachments.bulkPut(assets.map((asset) => ({ id: asset.id, asset, uploaded: 0 })));
  const { text } = await writeBackup(
    db,
    initial.bundle,
    { keys: initial.keys, recoveryKey: initial.recoveryKey },
    async (id) => requireValue(await db.attachments.get(id)).asset,
  );
  expect(new TextEncoder().encode(text).length).toBeLessThan(64 * 1024 * 1024);
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toStrictEqual(
    (await db.attachments.toArray()).map((row) => row.asset),
  );
  await db.attachments.clear();
  await restoreMissing(db, verified.backup, verified.keys);
  expect(await db.attachments.count()).toBe(1001);
  const restored = await db.attachments.bulkGet(assets.map((asset) => asset.id));
  expect(restored.map((row) => row?.asset)).toStrictEqual(assets);
});
it("rolls back the whole restore if attachment storage fails", async () => {
  db.attachments.hook("creating", fail);
  try {
    await expect(restoreMissing(db, data, initial.keys)).rejects.toThrow(
      "Attachment storage failed",
    );
  } finally {
    db.attachments.hook("creating").unsubscribe(fail);
  }
  expect(await db.bundle()).toBeUndefined();
  for (const table of [db.items, db.queue, db.revisions, db.attachments]) {
    expect(await table.count()).toBe(0);
  }
});
it("checks key compatibility again at commit time if the stored bundle has changed", async () => {
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey);
  await db.meta.put({ key: "bundle", value: { ...initial.bundle, id: crypto.randomUUID() } });
  await expect(restoreMissing(db, verified.backup, verified.keys)).rejects.toThrow("別の保管庫");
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

  await expect(
    writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async () => poisoned,
    ),
  ).rejects.toThrow("認証");
  expect(await db.attachments.get(good.id)).toBeUndefined();
  expect(await db.attachments.get(pending.id)).toStrictEqual({
    id: pending.id,
    asset: pending,
    uploaded: 0,
  });
  expect(await db.quarantinedAttachments()).toMatchObject([
    { id: good.id, reason: "unauthenticated" },
  ]);

  const { text } = await writeBackup(
    db,
    initial.bundle,
    { keys: initial.keys, recoveryKey: initial.recoveryKey },
    createCachingAttachmentFetcher(db, good),
  );
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toHaveLength(2);
  expect(await db.quarantinedAttachments()).toStrictEqual([]);
});
function createCachingAttachmentFetcher(
  store: LocalStore,
  good: Awaited<ReturnType<typeof encryptAttachment>>,
) {
  return async (id: string) => {
    if (id === good.id) {
      await store.cacheAttachment(good);
      return good;
    }
    return requireValue(await store.attachments.get(id)).asset;
  };
}
function createScopedAttachmentFetcher(
  requested: string[],
  sharedAsset: Awaited<ReturnType<typeof encryptAttachment>>,
  missingIds: string[],
) {
  return async (id: string) => {
    requested.push(id);
    if (id === sharedAsset.id) return sharedAsset;
    if (missingIds.includes(id)) throw new ApiError(404, { error: "ATTACHMENT_NOT_FOUND" });
    throw new Error(`Unexpected fetch for ${id}`);
  };
}
it("preserves unknown keyVersion attachments when backup fails and clears attachment quarantine on restore", async () => {
  const vault = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(vault.id));
  const future = await encryptAttachment(key, vault.id, 2, new Uint8Array([4, 5, 6]));
  await db.attachments.put({ id: future.id, asset: future, uploaded: 1 });
  await expect(
    writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async () => fail(),
    ),
  ).rejects.toThrow("鍵の更新");
  expect(await db.attachments.get(future.id)).toStrictEqual({
    id: future.id,
    asset: future,
    uploaded: 1,
  });
  expect(await db.quarantinedAttachments()).toStrictEqual([]);

  await db.attachments.clear();
  const asset = data.attachments[0];
  await db.meta.put({
    key: `${QUARANTINED_ATTACHMENT_PREFIX}${asset.id}`,
    value: { id: asset.id, asset, reason: "corrupt", quarantinedAt: 1 },
  });
  await restoreMissing(db, data, initial.keys);
  expect(await db.quarantinedAttachments()).toStrictEqual([]);
  expect((await db.attachments.get(asset.id))?.uploaded).toBe(0);
});
it("exports backups with cross-workspace refs, skips revoked uncached refs, and reports ATTACHMENT_NOT_FOUND skips", async () => {
  const vault = initial.bundle.vaults[0];
  const personalKey = requireValue(initial.keys.get(vault.id));
  const shared = await newWorkspace(initial.bundle, initial.keys, "Shared");
  const revoked = {
    ...(await newWorkspace(initial.bundle, initial.keys, "Revoked")),
    revoked: true,
  };
  const keys = new Map(initial.keys);
  await unlockWorkspaces(keys, initial.bundle, [shared, revoked]);
  const sharedKey = requireValue(keys.get(shared.id));
  const revokedKey = requireValue(keys.get(revoked.id));

  const sharedAsset = await encryptAttachment(personalKey, vault.id, 1, new Uint8Array([1, 2]));
  const revokedCached = await encryptAttachment(revokedKey, revoked.id, 1, new Uint8Array([3, 4]));
  const revokedUncachedId = crypto.randomUUID();
  const deletedUncachedId = crypto.randomUUID();
  const missingRefId = crypto.randomUUID();

  const personalPage = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `veylo-file:${sharedAsset.id} #file=${missingRefId}` }],
  };
  const sharedPage = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `#file=${sharedAsset.id}` }],
  };
  const deletedPage = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `veylo-file:${deletedUncachedId}` }],
  };
  const revokedPage = {
    ...createItem(),
    blocks: [{ type: "paragraph", content: `veylo-file:${revokedUncachedId}` }],
  };

  await db.meta.put({ key: "workspaces", value: [shared, revoked] });
  await db.items.bulkPut([
    {
      id: personalPage.id,
      item: await encryptItem(personalKey, vault.id, 1, personalPage.id, personalPage),
      version: 1,
      localOrder: 0,
    },
    {
      id: sharedPage.id,
      item: await encryptItem(sharedKey, shared.id, 1, sharedPage.id, sharedPage),
      version: 1,
      localOrder: 0,
    },
    {
      id: deletedPage.id,
      item: await encryptItem(personalKey, vault.id, 1, deletedPage.id, deletedPage, true),
      version: 1,
      localOrder: 0,
    },
    {
      id: revokedPage.id,
      item: await encryptItem(revokedKey, revoked.id, 1, revokedPage.id, revokedPage),
      version: 1,
      localOrder: 0,
    },
  ]);
  await db.attachments.put({ id: revokedCached.id, asset: revokedCached, uploaded: 1 });

  const requested: string[] = [];
  const { text, skippedAttachments } = await writeBackup(
    db,
    initial.bundle,
    { keys: keys, recoveryKey: initial.recoveryKey },
    createScopedAttachmentFetcher(requested, sharedAsset, [missingRefId, deletedUncachedId]),
  );
  expect(requested).not.toContain(revokedUncachedId);
  expect(requested).toContain(deletedUncachedId);
  expect(skippedAttachments).toBe(2);
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments.map((asset) => asset.id).toSorted()).toStrictEqual(
    [sharedAsset.id, revokedCached.id].toSorted(),
  );
});
it.for([
  ["R2 storage missing (502)", new ApiError(502, { error: "ATTACHMENT_STORAGE_MISSING" })],
  ["untyped 404", new ApiError(404, { error: "" })],
  ["device approval required (403)", new ApiError(403, { error: "DEVICE_APPROVAL_REQUIRED" })],
  ["turnstile or generic 403", new ApiError(403, { error: "TURNSTILE_REQUIRED" })],
  ["server error (500)", new ApiError(500, { error: "REQUEST_FAILED" })],
])(
  "aborts backup when an uncached referenced attachment fails with %s",
  async ([_label, error]) => {
    const vault = initial.bundle.vaults[0];
    const key = requireValue(initial.keys.get(vault.id));
    const missingId = crypto.randomUUID();
    const page = {
      ...createItem(),
      blocks: [{ type: "paragraph", content: `veylo-file:${missingId}` }],
    };
    await db.items.put({
      id: page.id,
      item: await encryptItem(key, vault.id, 1, page.id, page),
      version: 1,
      localOrder: 0,
    });
    await expect(
      writeBackup(
        db,
        initial.bundle,
        { keys: initial.keys, recoveryKey: initial.recoveryKey },
        async () => {
          throw error;
        },
      ),
    ).rejects.toBe(error);
  },
);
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
    writeBackup(
      db,
      initial.bundle,
      { keys: initial.keys, recoveryKey: initial.recoveryKey },
      async () => base64Invalid,
    ),
  ).rejects.toThrow("添付形式が不正です");
  expect(await db.quarantinedAttachments()).toMatchObject([{ id: good.id, reason: "corrupt" }]);

  const { text } = await writeBackup(
    db,
    initial.bundle,
    { keys: initial.keys, recoveryKey: initial.recoveryKey },
    async () => good,
  );
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup.attachments).toStrictEqual([good]);
  expect(await db.quarantinedAttachments()).toStrictEqual([]);
});

it("authenticates the whole archive without changing the ciphertext needed for retries", async () => {
  const sealed = await sealBackup(data, initial.recoveryKey);
  const text = JSON.stringify(sealed);
  expect(text).not.toContain(data.items[0].content.data);
  expect(text).not.toContain(data.attachments[0].content.data);
  const verified = await readBackup(text, initial.recoveryKey);
  expect(verified.backup).toStrictEqual(data);
  await expect(readBackup(text, generateRecoveryKey())).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const payload = sealed.payload;
  payload.data = payload.data.slice(4);
  await expect(readBackup(JSON.stringify(sealed), initial.recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});
