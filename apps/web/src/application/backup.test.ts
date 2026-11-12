import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { LocalStore } from "@veylo/storage";
import { createItem } from "@veylo/core";
import { setup, encryptItem, encryptAttachment, createBackup } from "@veylo/crypto";
import type { Backup } from "@veylo/shared";
import { readBackup, restoreMissing } from "./backup.client";

let initial: Awaited<ReturnType<typeof setup>>;
let data: Backup;
let db: LocalStore;
beforeAll(async () => {
  initial = await setup("backup module test master password");
  const vault = initial.bundle.vaults[0];
  const key = initial.keys.get(vault.id)!;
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
  await db.delete();
});

it("authenticates backup content and adds only missing records on repeated restoration", async () => {
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey, true);
  await restoreMissing(db, verified.backup);
  const current = { ...data.items[0], revisionId: crypto.randomUUID() };
  await db.items.put({ id: current.id, item: current, version: 5 });
  await restoreMissing(db, verified.backup);
  expect((await db.items.get(current.id))?.item).toEqual(current);
  expect(await db.items.count()).toBe(1);
  expect(await db.queue.count()).toBe(1);
  expect(await db.revisions.count()).toBe(1);
  expect(await db.attachments.count()).toBe(1);
});

it("rolls back the whole restore if attachment storage fails", async () => {
  const fail = () => {
    throw new Error("Attachment storage failed");
  };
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
  const verified = await readBackup(JSON.stringify(data), initial.recoveryKey, true);
  await db.meta.put({ key: "bundle", value: { ...initial.bundle, id: crypto.randomUUID() } });
  await expect(restoreMissing(db, verified.backup)).rejects.toThrow("別の保管庫");
  expect(await db.items.count()).toBe(0);
  expect(await db.attachments.count()).toBe(0);
});
