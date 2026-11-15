import { afterEach, beforeEach, expect, it } from "vitest";
import { LocalStore } from "./index";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";

let db: LocalStore;
beforeEach(() => {
  db = new LocalStore(`storage-test-${crypto.randomUUID()}`);
});
afterEach(async () => {
  await db.delete();
});

it("loads absent and persisted bundles", async () => {
  expect(await db.bundle()).toBeUndefined();
  const value = { id: crypto.randomUUID() };
  await db.meta.put({ key: "bundle", value });
  expect(await db.bundle()).toEqual(value);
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
  expect(await db.items.get(a.id)).toEqual({ id: a.id, item: final, version: 7 });
  expect(await db.queue.toArray()).toEqual(
    expect.arrayContaining([
      { id: final.revisionId, baseVersion: 7, item: final },
      { id: b.revisionId, baseVersion: 0, item: b },
    ]),
  );
  expect(await db.queue.count()).toBe(2);
  expect(await db.revisions.where("itemId").equals(a.id).count()).toBe(3);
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
  expect((await db.items.get(item.id))?.item).toEqual(item);
  expect(await db.queue.toArray()).toEqual([{ id: item.revisionId, baseVersion: 0, item }]);
  expect(await db.revisions.toArray()).toEqual([
    { id: item.revisionId, itemId: item.id, item, baseVersion: 0, localOrder: 1 },
  ]);
});

it("rejects substitution at an acknowledged version without changing stored data", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item, 3));
  const forged = { ...item, revisionId: crypto.randomUUID() };
  await expect(db.apply(syncEvent(forged, 3))).rejects.toThrow("差し替え");
  expect((await db.items.get(item.id))?.item).toEqual(item);
  expect(await db.revisions.get(forged.revisionId)).toBeUndefined();
});

it("accepts exact repeated events and ignores stale events", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item, 3));
  await db.apply(syncEvent(item, 3));
  await db.apply(syncEvent({ ...item, revisionId: crypto.randomUUID() }, 2));
  expect(await db.items.get(item.id)).toEqual({ id: item.id, item, version: 3 });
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
  expect(await db.conflicts.get(item.id)).toEqual({ id: item.id, local, remote, version: 2 });
  expect(await db.items.get(item.id)).toEqual({ id: item.id, item: local, version: 1 });
  expect((await db.queue.toArray())[0].item).toEqual(local);
  expect((await db.revisions.get(remote.revisionId))?.version).toBe(2);
});

it("does not conflict with its own pending revision or another item's pending edit", async () => {
  const item = encryptedItem();
  await db.save(item);
  await db.save(encryptedItem());
  await db.apply(syncEvent(item));
  expect(await db.items.get(item.id)).toEqual({ id: item.id, item, version: 1 });
  expect(await db.conflicts.count()).toBe(0);
  const next = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(next, 2));
  expect((await db.conflicts.get(item.id))?.remote).toEqual(next);
});

it("keeps a newer local edit when the same acknowledged version is pulled again", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const local = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  await db.apply(syncEvent(item));
  expect((await db.items.get(item.id))?.item).toEqual(local);
  expect(await db.conflicts.count()).toBe(0);
});

it("applies remote updates while retaining pending changes for other pages", async () => {
  const item = encryptedItem();
  await db.apply(syncEvent(item));
  const pending = Array.from({ length: 100 }, () => {
    const item = encryptedItem();
    return { id: item.revisionId, baseVersion: 0, item };
  });
  await db.queue.bulkAdd(pending);
  const next = { ...item, revisionId: crypto.randomUUID() };
  await db.apply(syncEvent(next, 2));
  expect(await db.items.get(item.id)).toEqual({ id: item.id, item: next, version: 2 });
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.queue.toArray()).toEqual(expect.arrayContaining(pending));
  expect(await db.queue.count()).toBe(pending.length);
});
