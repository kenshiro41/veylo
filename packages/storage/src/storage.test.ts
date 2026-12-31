import { Dexie } from "dexie";
import * as v from "valibot";
const fail = () => {
  throw new Error("disk full");
};
import { afterEach, assert, beforeEach, expect, it } from "vite-plus/test";
import { keyBundleSchema } from "@veylo/shared";
import { type Attachment } from "@veylo/shared";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { deleteOwnedTestStore } from "../../../tests/fixtures/storage";
import { LocalStore, QUARANTINED_ATTACHMENT_PREFIX } from "./index";

function fakeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: crypto.randomUUID(),
    vaultId: crypto.randomUUID(),
    keyVersion: 1,
    wrappedKey: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
    content: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
    ...overrides,
  };
}
let db: LocalStore;
beforeEach(() => {
  db = new LocalStore(`storage-test-${crypto.randomUUID()}`);
});
afterEach(async () => {
  await deleteOwnedTestStore(db);
});
it("preserves pending generation provenance and resets it after confirmation", async () => {
  const original = encryptedItem();
  await db.save(original);
  const upgraded = { ...original, revisionId: crypto.randomUUID(), keyVersion: 2 };
  await db.save(upgraded);
  expect((await db.revisions.get(upgraded.revisionId))?.draftKeyVersion).toBe(1);

  // A restored confirmed snapshot may still be in the outbox for idempotent replay.
  await db.confirmRevision(upgraded, 1);
  const next = { ...upgraded, revisionId: crypto.randomUUID(), keyVersion: 3 };
  await db.save(next);
  expect((await db.revisions.get(next.revisionId))?.draftKeyVersion).toBe(3);
  expect(await db.queue.toArray()).toStrictEqual([
    { id: next.revisionId, baseVersion: 0, item: next },
  ]);
});

it("recovers provenance for older revision rows without a draft marker", async () => {
  const original = encryptedItem();
  await db.save(original);
  const upgraded = { ...original, revisionId: crypto.randomUUID(), keyVersion: 2 };
  await db.save(upgraded);
  const revision = await db.revisions.get(upgraded.revisionId);
  expect(revision?.draftKeyVersion).toBe(1);
  await db.revisions.update(upgraded.revisionId, { draftKeyVersion: undefined });
  const next = { ...upgraded, revisionId: crypto.randomUUID(), keyVersion: 3 };
  await db.save(next);
  expect((await db.revisions.get(next.revisionId))?.draftKeyVersion).toBe(1);
});

it("loads absent and persisted bundles", async () => {
  expect(await db.bundle()).toBeUndefined();
  const value = v.parse(keyBundleSchema, legacy.bundle);
  await db.meta.put({ key: "bundle", value });
  expect(await db.bundle()).toStrictEqual(value);
});
function rejectWithFallback(reject: (reason?: unknown) => void, error: unknown, message: string) {
  reject(error ?? new Error(message));
}

const applyCollision = (store: LocalStore, foreign: ReturnType<typeof encryptedItem>) =>
  store.apply(syncEvent(foreign, 2));
const quarantineCollision = (store: LocalStore, foreign: ReturnType<typeof encryptedItem>) =>
  store.quarantine(foreign, 2, 2);
const savePendingEdit = (store: LocalStore, item: ReturnType<typeof encryptedItem>) =>
  store.save({ ...item, revisionId: crypto.randomUUID() });
const noPendingEdit = async () => {};

it.for([
  { operation: "apply", pending: false, prepare: noPendingEdit, run: applyCollision },
  { operation: "apply", pending: true, prepare: savePendingEdit, run: applyCollision },
  { operation: "quarantine", pending: false, prepare: noPendingEdit, run: quarantineCollision },
  { operation: "quarantine", pending: true, prepare: savePendingEdit, run: quarantineCollision },
])(
  "rejects a cross-vault page ID collision during $operation (pending: $pending)",
  async ({ prepare, run }) => {
    const item = encryptedItem();
    await db.apply(syncEvent(item));
    await prepare(db, item);
    const before = {
      items: await db.items.toArray(),
      queue: await db.queue.toArray(),
      revisions: await db.revisions.toArray(),
      meta: await db.meta.toArray(),
    };
    const foreign = { ...item, vaultId: crypto.randomUUID(), revisionId: crypto.randomUUID() };
    await expect(run(db, foreign)).rejects.toThrow("保管庫");
    expect(await db.items.toArray()).toStrictEqual(before.items);
    expect(await db.queue.toArray()).toStrictEqual(before.queue);
    expect(await db.revisions.toArray()).toStrictEqual(before.revisions);
    expect(await db.meta.toArray()).toStrictEqual(before.meta);
    expect(await db.conflicts.count()).toBe(0);
  },
);
it("keeps only the latest rejected snapshot and ignores stale events for a quarantined new page", async () => {
  const item = encryptedItem();
  const later = { ...item, revisionId: crypto.randomUUID() };
  const key = `quarantine:${item.vaultId}:${item.id}`;
  await db.quarantine(item, 1, 1);
  await db.quarantine(later, 2, 2);
  await db.quarantine(item, 1, 1);
  expect((await db.meta.get(key))?.value).toStrictEqual({ item: later, version: 2 });
  expect(await db.meta.where("key").startsWith("quarantine:").count()).toBe(1);
  await db.apply(syncEvent(item));
  expect(await db.items.count()).toBe(0);
  expect(await db.revisions.count()).toBe(0);
  const repaired = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(repaired, 3));
  expect((await db.items.get(item.id))?.item).toStrictEqual(repaired);
  expect(await db.meta.get(key)).toBeUndefined();
});
it("retains a newer valid conflict when an older rejected event arrives", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  await db.save({ ...item, revisionId: crypto.randomUUID() });
  const remote = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(remote, 3));
  const before = await db.conflicts.get(item.id);
  await db.quarantine({ ...item, revisionId: crypto.randomUUID() }, 2, 2);
  expect(await db.conflicts.get(item.id)).toStrictEqual(before);
  expect((await db.items.get(item.id))?.version).toBe(1);
  expect(await db.meta.get(`quarantine:${item.vaultId}:${item.id}`)).toBeUndefined();
});
it.for([
  {
    rejectedVersion: 2,
    expectedBase: 3,
    afterQuarantine: async (store: LocalStore, item: ReturnType<typeof encryptedItem>) => {
      await store.apply(syncEvent({ ...item, revisionId: crypto.randomUUID() }, 3));
    },
  },
  { rejectedVersion: 3, expectedBase: 3, afterQuarantine: async () => {} },
  { rejectedVersion: 4, expectedBase: 4, afterQuarantine: async () => {} },
])(
  "preserves the restored base or advances it when quarantining v$rejectedVersion",
  async ({ rejectedVersion, expectedBase, afterQuarantine }) => {
    const item = encryptedItem();
    await db.items.put({ id: item.id, item, version: 0, localOrder: 0 });
    await db.queue.put({ id: item.revisionId, baseVersion: 3, item });
    const edited = { ...item, revisionId: crypto.randomUUID() };
    await db.save(edited);
    const rejected = { ...item, revisionId: crypto.randomUUID() };
    await db.quarantine(rejected, rejectedVersion, rejectedVersion);
    expect(await db.queue.toArray()).toStrictEqual([
      { id: edited.revisionId, baseVersion: expectedBase, item: edited },
    ]);
    expect((await db.items.get(item.id))?.version).toBe(rejectedVersion);
    expect((await db.revisions.get(edited.revisionId))?.baseVersion).toBe(expectedBase);
    expect((await db.revisions.get(edited.revisionId))?.historyOrder[1]).toBe(expectedBase);
    expect(await db.revisions.get(rejected.revisionId)).toBeUndefined();
    await afterQuarantine(db, item);
    expect(await db.conflicts.count()).toBe(0);
    const next = { ...edited, revisionId: crypto.randomUUID() };
    await db.save(next);
    expect(await db.queue.toArray()).toStrictEqual([
      { id: next.revisionId, baseVersion: expectedBase, item: next },
    ]);
    expect((await db.revisions.get(next.revisionId))?.baseVersion).toBe(expectedBase);
  },
);
it("rolls back quarantine and version changes if rebasing the pending edit fails", async () => {
  const item = encryptedItem();
  await db.save(item);
  const before = await db.items.get(item.id);
  const queued = await db.queue.toArray();
  db.queue.hook("updating", fail);
  try {
    await expect(db.quarantine({ ...item, revisionId: crypto.randomUUID() }, 2, 2)).rejects.toThrow(
      "disk full",
    );
  } finally {
    db.queue.hook("updating").unsubscribe(fail);
  }
  expect(await db.items.get(item.id)).toStrictEqual(before);
  expect(await db.queue.toArray()).toStrictEqual(queued);
  expect(await db.meta.toArray()).toStrictEqual([]);
});
it("coalesces only the edited item, retains history, and uses its acknowledged base version", async () => {
  const a = encryptedItem();
  const b = encryptedItem();
  await db.apply(syncEvent(a, 7));
  await db.save(b);
  const edited = { ...a, revisionId: crypto.randomUUID() };
  await db.save(edited);
  const final = { ...edited, revisionId: crypto.randomUUID(), deleted: true };
  await db.save(final);
  expect(await db.items.get(a.id)).toStrictEqual({
    id: a.id,
    item: final,
    version: 7,
    localOrder: 2,
  });
  expect(await db.queue.toArray()).toStrictEqual(
    expect.arrayContaining([
      { id: final.revisionId, baseVersion: 7, item: final },
      { id: b.revisionId, baseVersion: 0, item: b },
    ]) as unknown,
  );
  expect(await db.queue.count()).toBe(2);
  expect(await db.revisions.where("itemId").equals(a.id).count()).toBe(3);
});
it("keeps a restored mutation base separate from the received version while saving and pulling", async () => {
  const item = encryptedItem();
  const pending = { ...item, revisionId: crypto.randomUUID() };
  await db.items.put({ id: item.id, item: pending, version: 0, localOrder: 0 });
  await db.queue.put({ id: pending.revisionId, baseVersion: 3, item: pending });
  const edited = { ...pending, revisionId: crypto.randomUUID() };
  await db.save(edited);
  expect(await db.queue.toArray()).toStrictEqual([
    { id: edited.revisionId, baseVersion: 3, item: edited },
  ]);
  expect((await db.revisions.get(edited.revisionId))?.baseVersion).toBe(3);
  expect((await db.items.get(item.id))?.version).toBe(0);

  const older = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(older, 2));
  await db.apply(syncEvent(item, 3));
  expect(await db.items.get(item.id)).toStrictEqual({
    id: item.id,
    item: edited,
    version: 3,
    localOrder: 1,
  });
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.queue.toArray()).toStrictEqual([
    { id: edited.revisionId, baseVersion: 3, item: edited },
  ]);
  expect((await db.revisionsPage(item.id)).revisions.map(({ id }) => id)).toStrictEqual([
    edited.revisionId,
    item.revisionId,
    older.revisionId,
  ]);

  const newer = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(newer, 4));
  expect(await db.conflicts.get(item.id)).toStrictEqual({
    id: item.id,
    local: edited,
    remote: newer,
    version: 4,
  });
});
it("rolls back items, revisions, and pending mutations together on a failed transaction", async () => {
  const item = encryptedItem();
  await db.save(item);
  const next = { ...item, revisionId: crypto.randomUUID() };
  await expect(
    db.transaction("rw", [db.items, db.queue, db.revisions], async () => {
      await db.save(next);
      throw new Error("disk failure");
    }),
  ).rejects.toThrow("disk failure");
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect(await db.queue.toArray()).toStrictEqual([{ id: item.revisionId, baseVersion: 0, item }]);
  expect(await db.revisions.toArray()).toStrictEqual([
    expect.objectContaining({
      id: item.revisionId,
      itemId: item.id,
      item,
      baseVersion: 0,
      localOrder: 1,
    }) as unknown,
  ]);
});
it("rejects substitution at an acknowledged version without changing stored data", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item, 3));
  const forged = { ...item, revisionId: crypto.randomUUID() };
  await expect(db.apply(syncEvent(forged, 3))).rejects.toThrow("差し替え");
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect(await db.revisions.get(forged.revisionId)).toBeUndefined();
});
it("rejects a substituted confirmed version while preserving a pending edit", async () => {
  const confirmed = encryptedItem();
  const draft = { ...confirmed, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(confirmed, 3));
  await db.save(draft);
  await db.apply(syncEvent(confirmed, 3));
  const forged = { ...confirmed, revisionId: crypto.randomUUID() };
  const before = await db.revisions.toArray();
  await expect(db.apply(syncEvent(forged, 3))).rejects.toThrow("差し替え");
  expect(await db.revisions.toArray()).toStrictEqual(before);
  expect((await db.items.get(confirmed.id))?.item).toStrictEqual(draft);
  expect(await db.queue.toArray()).toStrictEqual([
    { id: draft.revisionId, baseVersion: 3, item: draft },
  ]);
  expect(await db.conflicts.count()).toBe(0);
});
it("accepts exact repeated events and ignores stale events", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item, 3));
  await db.apply(syncEvent(item, 3));
  await db.apply(syncEvent({ ...item, revisionId: crypto.randomUUID() }, 2));
  expect(await db.items.get(item.id)).toStrictEqual({
    id: item.id,
    item,
    version: 3,
    localOrder: 0,
  });
  expect(await db.revisions.count()).toBe(1);
  expect(await db.conflicts.count()).toBe(0);
});
it("retains local and remote edits when pull discovers a concurrent revision", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const local = { ...item, revisionId: crypto.randomUUID() };
  const remote = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  await db.apply(syncEvent(remote, 2));
  expect(await db.conflicts.get(item.id)).toStrictEqual({ id: item.id, local, remote, version: 2 });
  expect(await db.items.get(item.id)).toStrictEqual({
    id: item.id,
    item: local,
    version: 1,
    localOrder: 1,
  });
  expect((await db.queue.toArray())[0].item).toStrictEqual(local);
  expect((await db.revisions.get(remote.revisionId))?.version).toBe(2);
});
it("keeps the newest conflict across duplicates and reversed delivery, and rejects substitution", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const local = { ...item, revisionId: crypto.randomUUID() };
  const older = { ...item, revisionId: crypto.randomUUID() };
  const newer = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  await db.apply(syncEvent(newer, 3));
  await db.apply(syncEvent(older, 2));
  expect((await db.conflicts.get(item.id))?.remote).toStrictEqual(newer);
  await db.apply(syncEvent(newer, 3));
  expect(await db.conflicts.get(item.id)).toStrictEqual({
    id: item.id,
    local,
    remote: newer,
    version: 3,
  });
  const forged = { ...item, revisionId: crypto.randomUUID() };
  await expect(db.apply(syncEvent(forged, 3))).rejects.toThrow("差し替え");
  expect((await db.conflicts.get(item.id))?.remote).toStrictEqual(newer);
  expect((await db.items.get(item.id))?.item).toStrictEqual(local);
  expect((await db.queue.toArray())[0].item).toStrictEqual(local);
  expect(await db.revisions.get(forged.revisionId)).toBeUndefined();
});
it("rolls back the received checkpoint and conflict when saving its revision fails", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const local = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  const remote = { ...item, revisionId: crypto.randomUUID() };
  db.revisions.hook("creating", failPersistence);
  try {
    await expect(db.apply(syncEvent(remote, 2))).rejects.toThrow("disk full");
  } finally {
    db.revisions.hook("creating").unsubscribe(failPersistence);
  }
  expect((await db.meta.get(`sync-head:${item.vaultId}`))?.value).toBe(1);
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.revisions.get(remote.revisionId)).toBeUndefined();
  expect((await db.items.get(item.id))?.item).toStrictEqual(local);
  expect((await db.queue.toArray())[0].item).toStrictEqual(local);
});
it("does not conflict with its own pending revision or another item's pending edit", async () => {
  const item = encryptedItem();
  await db.save(item);
  await db.save(encryptedItem());
  await db.apply(syncEvent(item));
  expect(await db.items.get(item.id)).toStrictEqual({
    id: item.id,
    item,
    version: 1,
    localOrder: 1,
  });
  expect(await db.conflicts.count()).toBe(0);
  const next = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(next, 2));
  expect((await db.conflicts.get(item.id))?.remote).toStrictEqual(next);
});
it("keeps a newer local edit when the same acknowledged version is pulled again", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const local = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  await db.apply(syncEvent(item));
  expect((await db.items.get(item.id))?.item).toStrictEqual(local);
  expect(await db.conflicts.count()).toBe(0);
});
it("applies remote updates while retaining pending changes for other pages", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const pending = Array.from({ length: 100 }, () => {
    const candidateItem = encryptedItem();
    return { id: candidateItem.revisionId, baseVersion: 0, item: candidateItem };
  });
  await db.queue.bulkAdd(pending);
  const next = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(next, 2));
  expect(await db.items.get(item.id)).toStrictEqual({
    id: item.id,
    item: next,
    version: 2,
    localOrder: 0,
  });
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.queue.toArray()).toStrictEqual(expect.arrayContaining(pending) as unknown);
  expect(await db.queue.count()).toBe(pending.length);
});
const failPersistence = () => {
  throw new DOMException("disk full", "QuotaExceededError");
};
it("caches verified attachments, clears quarantine, and preserves unsent outbox rows", async () => {
  const remote = fakeAttachment();
  await db.meta.put({
    key: `${QUARANTINED_ATTACHMENT_PREFIX}${remote.id}`,
    value: { id: remote.id, asset: remote, reason: "unauthenticated", quarantinedAt: 1 },
  });
  await db.cacheAttachment(remote);
  expect(await db.attachments.get(remote.id)).toStrictEqual({
    id: remote.id,
    asset: remote,
    uploaded: 1,
  });
  expect(await db.quarantinedAttachments()).toStrictEqual([]);

  const pending = fakeAttachment();
  await db.attachments.put({ id: pending.id, asset: pending, uploaded: 0 });
  const replacement = fakeAttachment({ id: pending.id });
  await db.cacheAttachment(replacement);
  expect(await db.attachments.get(pending.id)).toStrictEqual({
    id: pending.id,
    asset: pending,
    uploaded: 0,
  });
});
it("quarantines malformed attachment data only if it still matches", async () => {
  const id = crypto.randomUUID();
  const asset = { id, content: ["invalid"] };
  await db.table("attachments").put({ id, asset, uploaded: 1 });
  expect(await db.quarantineAttachment(id, { id, content: ["different"] }, "corrupt")).toBe(false);
  expect(await db.quarantineAttachment(id, asset, "corrupt")).toBe(true);
  expect(await db.quarantinedAttachments()).toMatchObject([{ id, asset, reason: "corrupt" }]);
});
it("quarantines only matching uploaded remote caches and leaves outbox rows untouched", async () => {
  const pending = fakeAttachment();
  await db.attachments.put({ id: pending.id, asset: pending, uploaded: 0 });
  expect(await db.quarantineAttachment(pending.id, pending, "unauthenticated")).toBe(false);
  expect(await db.attachments.get(pending.id)).toStrictEqual({
    id: pending.id,
    asset: pending,
    uploaded: 0,
  });

  const remote = fakeAttachment();
  await db.attachments.put({ id: remote.id, asset: remote, uploaded: 1 });
  const mismatch = { ...remote, content: { ...remote.content, data: "changed" } };
  expect(await db.quarantineAttachment(remote.id, mismatch, "corrupt")).toBe(false);
  expect(await db.attachments.get(remote.id)).toBeDefined();

  const { content, ...rest } = remote;
  expect(await db.quarantineAttachment(remote.id, { content, ...rest }, "foreign-vault")).toBe(
    true,
  );
  expect(await db.attachments.get(remote.id)).toBeUndefined();
  const quarantined = await db.quarantinedAttachments();
  expect(quarantined).toMatchObject([{ id: remote.id, asset: remote, reason: "foreign-vault" }]);

  await db.clearQuarantinedAttachment(remote.id);
  expect(await db.quarantinedAttachments()).toStrictEqual([]);

  await db.meta.put({
    key: `${QUARANTINED_ATTACHMENT_PREFIX}${remote.id}`,
    value: { id: remote.id, asset: remote, reason: "invalid-reason", quarantinedAt: 1 },
  });
  await expect(db.quarantinedAttachments()).rejects.toThrow("理由が不正");

  await db.meta.put({
    key: `${QUARANTINED_ATTACHMENT_PREFIX}${remote.id}`,
    value: { id: remote.id, asset: remote, reason: "corrupt", quarantinedAt: -1 },
  });
  await expect(db.quarantinedAttachments()).rejects.toThrow("日時が不正");
});

it("upgrades v1 IndexedDB stores to v2 vault indexes and executes vault-scoped queries", async () => {
  const name = `storage-v1-upgrade-${crypto.randomUUID()}`;
  const vaultA = crypto.randomUUID();
  const vaultB = crypto.randomUUID();
  const itemA = encryptedItem({ vaultId: vaultA });
  const itemB = encryptedItem({ vaultId: vaultB });

  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name, 10);
    req.addEventListener(
      "upgradeneeded",
      () => {
        const rawDb = req.result;
        rawDb.createObjectStore("items", { keyPath: "id" });
        rawDb.createObjectStore("queue", { keyPath: "id" }).createIndex("item.id", "item.id");
        rawDb.createObjectStore("conflicts", { keyPath: "id" });
        rawDb.createObjectStore("revisions", { keyPath: "id" }).createIndex("itemId", "itemId");
        rawDb.createObjectStore("meta", { keyPath: "key" });
        rawDb
          .createObjectStore("attachments", { keyPath: "id" })
          .createIndex("uploaded", "uploaded");
      },
      { once: true },
    );
    req.addEventListener("error", () => rejectWithFallback(reject, req.error, "open failed"), {
      once: true,
    });
    req.addEventListener(
      "success",
      () => {
        const rawDb = req.result;
        const tx = rawDb.transaction(["items", "queue", "conflicts"], "readwrite");
        tx.objectStore("items").put({ id: itemA.id, item: itemA, version: 1 });
        tx.objectStore("items").put({ id: itemB.id, item: itemB, version: 2 });
        tx.objectStore("queue").put({ id: itemA.revisionId, baseVersion: 1, item: itemA });
        tx.objectStore("queue").put({ id: itemB.revisionId, baseVersion: 2, item: itemB });
        tx.objectStore("conflicts").put({ id: itemA.id, local: itemA, remote: itemA, version: 2 });
        tx.addEventListener(
          "complete",
          () => {
            rawDb.close();
            resolve();
          },
          { once: true },
        );
        tx.addEventListener("error", () => rejectWithFallback(reject, tx.error, "seed failed"), {
          once: true,
        });
      },
      { once: true },
    );
  });

  const upgraded = new LocalStore(name);
  try {
    await upgraded.open();
    expect(await upgraded.itemsByVault(vaultA)).toStrictEqual([
      { id: itemA.id, item: itemA, version: 1, localOrder: 0 },
    ]);
    expect(await upgraded.itemsByVault(vaultB)).toStrictEqual([
      { id: itemB.id, item: itemB, version: 2, localOrder: 0 },
    ]);
    expect(await upgraded.itemsByIds([])).toStrictEqual([]);
    expect(await upgraded.itemsByIds([itemB.id])).toStrictEqual([
      { id: itemB.id, item: itemB, version: 2, localOrder: 0 },
    ]);
    expect(new Set(await upgraded.itemVaultIds())).toStrictEqual(new Set([vaultA, vaultB]));
    expect(await upgraded.queueByVault(vaultA)).toStrictEqual([
      { id: itemA.revisionId, baseVersion: 1, item: itemA },
    ]);
    expect(await upgraded.conflictsByVault(vaultA)).toStrictEqual([
      { id: itemA.id, local: itemA, remote: itemA, version: 2 },
    ]);
    expect(await upgraded.conflictsByVault(vaultB)).toStrictEqual([]);
    expect(await upgraded.conflictCountByVault(vaultA)).toBe(1);
    expect(await upgraded.conflictCountByVault(vaultB)).toBe(0);
  } finally {
    await deleteOwnedTestStore(upgraded);
  }
});

it("upgrades v2 revisions to v3 historyOrder, preserves ordering fallback, and continues monotonic localOrder", async () => {
  const name = `storage-v2-upgrade-${crypto.randomUUID()}`;
  const itemId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const legacyOlder = encryptedItem({ id: itemId, vaultId, updatedAt: 100 });
  const legacySameA = encryptedItem({
    id: itemId,
    vaultId,
    updatedAt: 300,
    revisionId: "00000000-0000-4000-8000-000000000001",
  });
  const legacySameB = encryptedItem({
    id: itemId,
    vaultId,
    updatedAt: 300,
    revisionId: "00000000-0000-4000-8000-000000000002",
  });
  const legacySameC = encryptedItem({
    id: itemId,
    vaultId,
    updatedAt: 300,
    revisionId: "00000000-0000-4000-8000-000000000003",
  });
  const confirmedV1 = encryptedItem({ id: itemId, vaultId, updatedAt: 500 });
  const confirmedV2 = encryptedItem({ id: itemId, vaultId, updatedAt: 200 });
  const draftV2First = encryptedItem({ id: itemId, vaultId, updatedAt: 400 });
  const draftV2Second = encryptedItem({ id: itemId, vaultId, updatedAt: 50 });

  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name, 20);
    req.addEventListener(
      "upgradeneeded",
      () => {
        const rawDb = req.result;
        rawDb
          .createObjectStore("items", { keyPath: "id" })
          .createIndex("item.vaultId", "item.vaultId");
        const queueStore = rawDb.createObjectStore("queue", { keyPath: "id" });
        queueStore.createIndex("item.id", "item.id");
        queueStore.createIndex("item.vaultId", "item.vaultId");
        rawDb
          .createObjectStore("conflicts", { keyPath: "id" })
          .createIndex("local.vaultId", "local.vaultId");
        rawDb.createObjectStore("revisions", { keyPath: "id" }).createIndex("itemId", "itemId");
        rawDb.createObjectStore("meta", { keyPath: "key" });
        rawDb
          .createObjectStore("attachments", { keyPath: "id" })
          .createIndex("uploaded", "uploaded");
      },
      { once: true },
    );
    req.addEventListener("error", () => rejectWithFallback(reject, req.error, "open failed"), {
      once: true,
    });
    req.addEventListener(
      "success",
      () => {
        const rawDb = req.result;
        const tx = rawDb.transaction(["items", "revisions"], "readwrite");
        tx.objectStore("items").put({ id: itemId, item: draftV2Second, version: 2 });
        tx.objectStore("revisions").put({ id: legacyOlder.revisionId, itemId, item: legacyOlder });
        tx.objectStore("revisions").put({ id: legacySameA.revisionId, itemId, item: legacySameA });
        tx.objectStore("revisions").put({ id: legacySameB.revisionId, itemId, item: legacySameB });
        tx.objectStore("revisions").put({ id: legacySameC.revisionId, itemId, item: legacySameC });
        tx.objectStore("revisions").put({
          id: confirmedV1.revisionId,
          itemId,
          item: confirmedV1,
          version: 1,
          localOrder: 1,
        });
        tx.objectStore("revisions").put({
          id: confirmedV2.revisionId,
          itemId,
          item: confirmedV2,
          version: 2,
          localOrder: 2,
        });
        tx.objectStore("revisions").put({
          id: draftV2First.revisionId,
          itemId,
          item: draftV2First,
          baseVersion: 2,
          localOrder: 3,
        });
        tx.objectStore("revisions").put({
          id: draftV2Second.revisionId,
          itemId,
          item: draftV2Second,
          baseVersion: 2,
          localOrder: 4,
        });
        tx.addEventListener(
          "complete",
          () => {
            rawDb.close();
            resolve();
          },
          { once: true },
        );
        tx.addEventListener("error", () => rejectWithFallback(reject, tx.error, "seed failed"), {
          once: true,
        });
      },
      { once: true },
    );
  });

  const upgraded = new LocalStore(name);
  try {
    await upgraded.open();
    const first = await upgraded.revisionsPage(itemId, { limit: 2 });
    expect(first.hasMore).toBe(true);
    expect(first.revisions.map((r) => r.id)).toStrictEqual([
      draftV2Second.revisionId,
      draftV2First.revisionId,
    ]);
    assert(first.nextCursor);
    const second = await upgraded.revisionsPage(itemId, {
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.hasMore).toBe(true);
    expect(second.revisions.map((r) => r.id)).toStrictEqual([
      confirmedV2.revisionId,
      confirmedV1.revisionId,
    ]);
    assert(second.nextCursor);
    // Same-millisecond legacy rows split across page 3 and page 4 deterministically by id descending.
    const third = await upgraded.revisionsPage(itemId, {
      limit: 2,
      cursor: second.nextCursor,
    });
    expect(third.hasMore).toBe(true);
    expect(third.reset).toBe(false);
    expect(third.revisions.map((r) => r.id)).toStrictEqual([
      legacySameC.revisionId,
      legacySameB.revisionId,
    ]);
    assert(third.nextCursor);
    const fourth = await upgraded.revisionsPage(itemId, {
      limit: 2,
      cursor: third.nextCursor,
    });
    expect(fourth.hasMore).toBe(false);
    expect(fourth.nextCursor).toBeNull();
    expect(fourth.reset).toBe(false);
    expect(fourth.revisions.map((r) => r.id)).toStrictEqual([
      legacySameA.revisionId,
      legacyOlder.revisionId,
    ]);

    // v2->v3 upgrade pre-initializes items.localOrder so the first save needs no full scan.
    expect((await upgraded.items.get(itemId))?.localOrder).toBe(4);
    const nextSave = encryptedItem({ id: itemId, vaultId, updatedAt: 10 });
    await upgraded.save(nextSave);
    expect((await upgraded.revisions.get(nextSave.revisionId))?.localOrder).toBe(5);
    expect((await upgraded.items.get(itemId))?.localOrder).toBe(5);
  } finally {
    await deleteOwnedTestStore(upgraded);
  }
});

it("paginates revisions stably across concurrent saves, rejects foreign cursors, and retains localOrder across apply", async () => {
  const base = encryptedItem();
  const revIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const next = { ...base, revisionId: crypto.randomUUID(), updatedAt: 1000 + i };
    await db.save(next);
    revIds.push(next.revisionId);
  }

  const page1 = await db.revisionsPage(base.id, { limit: 2 });
  expect(page1.hasMore).toBe(true);
  expect(page1.revisions.map((r) => r.id)).toStrictEqual([revIds[4], revIds[3]]);

  // Saving a newer revision while paging must not shift or duplicate older pages.
  const concurrent = { ...base, revisionId: crypto.randomUUID(), updatedAt: 2000 };
  await db.save(concurrent);
  expect((await db.revisions.get(concurrent.revisionId))?.localOrder).toBe(6);

  assert(page1.nextCursor);
  const page2 = await db.revisionsPage(base.id, {
    limit: 2,
    cursor: page1.nextCursor,
  });
  expect(page2.hasMore).toBe(true);
  expect(page2.revisions.map((r) => r.id)).toStrictEqual([revIds[2], revIds[1]]);

  assert(page2.nextCursor);
  const page3 = await db.revisionsPage(base.id, {
    limit: 2,
    cursor: page2.nextCursor,
  });
  expect(page3.hasMore).toBe(false);
  expect(page3.nextCursor).toBeNull();
  expect(page3.revisions.map((r) => r.id)).toStrictEqual([revIds[0]]);

  await expect(
    db.revisionsPage(crypto.randomUUID(), { limit: 2, cursor: page1.nextCursor }),
  ).rejects.toThrow("カーソル");

  // Remote apply must preserve localOrder counter so subsequent local saves keep increasing.
  const remote = { ...base, revisionId: crypto.randomUUID(), updatedAt: 3000 };
  await db.queue.clear();
  await db.apply(syncEvent(remote, 10));
  expect((await db.items.get(base.id))?.localOrder).toBe(6);
  const afterApply = { ...base, revisionId: crypto.randomUUID(), updatedAt: 100 };
  await db.save(afterApply);
  expect((await db.revisions.get(afterApply.revisionId))?.localOrder).toBe(7);
});

it("initializes localOrder to 0 for remote-only v2 pages on v3 upgrade and on fresh v3 apply without scanning revisions on first save", async () => {
  // Case 1: v2 DB containing only confirmed remote revisions (no localOrder anywhere).
  const name = `storage-v2-remote-only-${crypto.randomUUID()}`;
  const itemId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const v1 = encryptedItem({ id: itemId, vaultId, updatedAt: 100 });
  const v2 = encryptedItem({ id: itemId, vaultId, updatedAt: 200 });
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name, 20);
    req.addEventListener(
      "upgradeneeded",
      () => {
        const rawDb = req.result;
        rawDb
          .createObjectStore("items", { keyPath: "id" })
          .createIndex("item.vaultId", "item.vaultId");
        const queueStore = rawDb.createObjectStore("queue", { keyPath: "id" });
        queueStore.createIndex("item.id", "item.id");
        queueStore.createIndex("item.vaultId", "item.vaultId");
        rawDb
          .createObjectStore("conflicts", { keyPath: "id" })
          .createIndex("local.vaultId", "local.vaultId");
        rawDb.createObjectStore("revisions", { keyPath: "id" }).createIndex("itemId", "itemId");
        rawDb.createObjectStore("meta", { keyPath: "key" });
        rawDb
          .createObjectStore("attachments", { keyPath: "id" })
          .createIndex("uploaded", "uploaded");
      },
      { once: true },
    );
    req.addEventListener("error", () => rejectWithFallback(reject, req.error, "open failed"), {
      once: true,
    });
    req.addEventListener(
      "success",
      () => {
        const rawDb = req.result;
        const tx = rawDb.transaction(["items", "revisions"], "readwrite");
        tx.objectStore("items").put({ id: itemId, item: v2, version: 2 });
        tx.objectStore("revisions").put({ id: v1.revisionId, itemId, item: v1, version: 1 });
        tx.objectStore("revisions").put({ id: v2.revisionId, itemId, item: v2, version: 2 });
        tx.addEventListener(
          "complete",
          () => {
            rawDb.close();
            resolve();
          },
          { once: true },
        );
        tx.addEventListener("abort", () => rejectWithFallback(reject, tx.error, "seed failed"), {
          once: true,
        });
      },
      { once: true },
    );
  });

  const upgraded = new LocalStore(name);
  try {
    await upgraded.open();
    expect((await upgraded.items.get(itemId))?.localOrder).toBe(0);
    const localAfterUpgrade = encryptedItem({ id: itemId, vaultId, updatedAt: 50 });
    await upgraded.save(localAfterUpgrade);
    expect((await upgraded.items.get(itemId))?.localOrder).toBe(1);
    expect((await upgraded.revisions.get(localAfterUpgrade.revisionId))?.localOrder).toBe(1);
  } finally {
    await deleteOwnedTestStore(upgraded);
  }

  // Case 2: Fresh v3 store receiving remote-only events via apply() initializes localOrder=0.
  const remote1 = encryptedItem();
  const remote2 = { ...remote1, revisionId: crypto.randomUUID(), updatedAt: remote1.updatedAt + 1 };
  await db.apply(syncEvent(remote1, 1));
  await db.apply(syncEvent(remote2, 2));
  expect((await db.items.get(remote1.id))?.localOrder).toBe(0);
  const firstLocal = { ...remote1, revisionId: crypto.randomUUID(), updatedAt: 10 };
  await db.save(firstLocal);
  expect((await db.items.get(remote1.id))?.localOrder).toBe(1);
  expect((await db.revisions.get(firstLocal.revisionId))?.localOrder).toBe(1);
});

it("preserves version 3 outbox and attachment data when adding the pending attachment index", async () => {
  const old = new Dexie(db.name);
  old.version(3).stores({
    items: "id, item.vaultId",
    queue: "id, item.id, item.vaultId",
    conflicts: "id, local.vaultId",
    revisions: "id, itemId, historyOrder",
    meta: "key",
    attachments: "id, uploaded",
  });
  const item = encryptedItem();
  const queued = { id: item.revisionId, baseVersion: 0, item };
  const pending = fakeAttachment();
  const uploaded = fakeAttachment();
  const rows = [
    { id: pending.id, asset: pending, uploaded: 0 },
    { id: uploaded.id, asset: uploaded, uploaded: 1 },
  ];
  try {
    await old.table("queue").put(queued);
    await old.table("attachments").bulkPut(rows);
  } finally {
    old.close();
  }
  await db.open();
  expect(await db.queue.get(queued.id)).toStrictEqual(queued);
  expect(await db.attachments.bulkGet(rows.map(({ id }) => id))).toStrictEqual(rows);
  expect(await db.pendingCount()).toBe(2);
  expect(await db.hasPendingForVaults([item.vaultId])).toBe(true);
  expect(await db.hasPendingForVaults([pending.vaultId])).toBe(true);
  expect(await db.hasPendingForVaults([uploaded.vaultId])).toBe(false);
  expect(await db.hasPendingForVaults([uploaded.vaultId, pending.vaultId])).toBe(true);
  expect(await db.hasPendingForVaults([])).toBe(false);
});

it("rejects an earlier version for a pending revision without corrupting the confirmed history", async () => {
  const confirmed = encryptedItem();
  await db.apply(syncEvent(confirmed, 3));
  const pending = { ...confirmed, revisionId: crypto.randomUUID() };
  await db.save(pending);
  const before = await db.revisions.toArray();
  await expect(db.apply(syncEvent(pending, 2))).rejects.toThrow("基準版");
  expect(await db.revisions.toArray()).toStrictEqual(before);
  expect(await db.queue.toArray()).toStrictEqual([
    { id: pending.revisionId, baseVersion: 3, item: pending },
  ]);
  await db.apply(syncEvent(pending, 4));
  expect((await db.revisions.get(pending.revisionId))?.version).toBe(4);
});

it("confirms a revision directly and rejects a substituted event matching a stored conflict version", async () => {
  const local = encryptedItem();
  await db.save(local);
  await db.confirmRevision(local, 1);
  expect((await db.revisions.get(local.revisionId))?.version).toBe(1);

  const conflictedRemote = { ...local, revisionId: crypto.randomUUID() };
  await db.conflicts.put({
    id: local.id,
    local,
    remote: conflictedRemote,
    version: 2,
  });
  const forged = { ...local, revisionId: crypto.randomUUID() };
  await expect(db.apply(syncEvent(forged, 2))).rejects.toThrow("差し替え");
  expect((await db.conflicts.get(local.id))?.remote).toStrictEqual(conflictedRemote);
});

it("preserves an existing snapshot when a different revision claims its confirmed version", async () => {
  const item = encryptedItem();
  await db.items.put({ id: item.id, item, version: 2, localOrder: 0 });
  const remote = { ...item, revisionId: crypto.randomUUID() };
  await expect(db.apply(syncEvent(remote, 2))).rejects.toThrow("差し替え");
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect(await db.revisions.count()).toBe(0);
});

it("rejects malformed terminal updates and later writes without advancing the trusted head", async () => {
  const item = encryptedItem();
  const navigation = { ...item.content, purged: true as const };
  await expect(db.apply(syncEvent({ ...item, deleted: false, navigation }))).rejects.toThrow(
    "不正な完全削除",
  );
  const terminal = { ...item, deleted: true, navigation };
  await db.apply(syncEvent(terminal));
  await expect(
    db.apply(syncEvent(encryptedItem({ id: item.id, vaultId: item.vaultId }), 2)),
  ).rejects.toThrow("完全削除");
  expect(await db.items.get(item.id)).toMatchObject({ item: terminal, version: 1 });
  expect((await db.meta.get(`sync-head:${item.vaultId}`))?.value).toBe(1);
});
