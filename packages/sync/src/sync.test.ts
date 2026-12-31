const fail = (key: string) => {
  if (key.startsWith("unverified:")) throw new Error("disk full");
};
import { expect, it } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
import { type EncryptedItem } from "@veylo/shared";
import { applyReceivedEvent, synchronize } from "./index";
import { registerFixtureHooks, vaultId, encrypted, server, store } from "./sync.fixture";
registerFixtureHooks();
it("records a receipt without replacing verified content and clears it after a valid repair", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  const rejected = await transport.push({ id: item.revisionId, item, baseVersion: 0 });
  const key = `body-receipt:${vaultId}:${item.id}`;
  await applyReceivedEvent(db, rejected, async () => "unauthenticated", false);
  expect(await db.meta.get(key)).toBeUndefined();
  await applyReceivedEvent(db, rejected, async () => "unauthenticated");
  expect((await db.meta.get(key))?.value).toBe(1);
  expect(await db.items.get(item.id)).toBeUndefined();
  const next = encrypted(item.id);
  const repaired = await transport.push({ id: next.revisionId, item: next, baseVersion: 1 });
  await applyReceivedEvent(db, repaired, async () => true);
  expect(await db.meta.get(key)).toBeUndefined();
  expect(await db.meta.get(`unverified:${vaultId}:${item.id}`)).toBeUndefined();
  expect(await db.items.get(item.id)).toMatchObject({ item: next, version: 2 });
});
it("never rebases pending edits or trusted heads from unauthenticated events and accepts a valid repair", async () => {
  const db = store();
  const transport = server();
  const good = encrypted();
  await db.apply(await transport.push({ id: good.revisionId, item: good, baseVersion: 0 }));
  const local = encrypted(good.id);
  await db.save(local);
  const queued = await db.queue.toArray();
  const bad = encrypted(good.id);
  const event = await transport.push({ id: bad.revisionId, item: bad, baseVersion: 1 });
  event.version = 999;
  await synchronize(db, transport, undefined, async () => "unauthenticated");
  expect(await db.items.get(good.id)).toStrictEqual({
    id: good.id,
    item: local,
    version: 1,
    localOrder: 1,
  });
  expect(await db.queue.toArray()).toStrictEqual(queued);
  expect((await db.meta.get(`sync-head:${vaultId}`))?.value).toBe(1);
  expect((await db.meta.get("cursor"))?.value).toBe(2);
  expect(await db.revisions.get(bad.revisionId)).toBeUndefined();
  expect(await db.conflicts.count()).toBe(0);
  const repaired = encrypted(good.id);
  const repair = { item: repaired, mutationId: repaired.revisionId, version: 3, cursor: 3 };
  transport.events.push(repair);
  transport.items.set(good.id, repair);
  await synchronize(db, transport, undefined, async () => true);
  expect((await db.conflicts.get(good.id))?.remote).toStrictEqual(repaired);
  expect((await db.conflicts.get(good.id))?.version).toBe(3);
  expect(await db.queue.toArray()).toStrictEqual(queued);
  expect((await db.meta.get(`unverified:${vaultId}:${good.id}`))?.value).toStrictEqual({
    item: bad,
  });
});
it.for([
  { channel: "pull", prepare: async () => {} },
  {
    channel: "conflict",
    prepare: async (db: ReturnType<typeof store>, itemId: string) => {
      await db.save(encrypted(itemId));
    },
  },
])(
  "keeps the cursor, trusted state and outbox if an unauthenticated $channel cannot be persisted",
  async ({ prepare }) => {
    const db = store();
    const transport = server();
    const bad = encrypted();
    await transport.push({ id: bad.revisionId, item: bad, baseVersion: 0 });
    await prepare(db, bad.id);
    const before = await db.items.toArray();
    const queued = await db.queue.toArray();
    db.meta.hook("creating", fail);
    try {
      await expect(
        synchronize(db, transport, undefined, async () => "unauthenticated"),
      ).rejects.toThrow("disk full");
    } finally {
      db.meta.hook("creating").unsubscribe(fail);
    }
    expect(await db.items.toArray()).toStrictEqual(before);
    expect(await db.queue.toArray()).toStrictEqual(queued);
    expect(await db.meta.toArray()).toStrictEqual([]);
    expect(await db.conflicts.count()).toBe(0);
  },
);
it("isolates an unauthenticated conflict even when its claimed version rolls back trusted state", async () => {
  const db = store();
  const good = encrypted();
  await db.apply({ item: good, mutationId: good.revisionId, version: 7, cursor: 7 });
  await db.save(encrypted(good.id));
  const queued = await db.queue.toArray();
  const bad = encrypted(good.id);
  const transport = {
    async push() {
      throw new ApiError(409, { item: bad, version: 1 });
    },
    async pull(cursor: number) {
      return { events: [], cursor, more: false };
    },
  };
  await db.meta.put({ key: "cursor", value: 7 });
  await synchronize(db, transport, undefined, async () => "unauthenticated");
  expect(await db.queue.toArray()).toStrictEqual(queued);
  expect((await db.items.get(good.id))?.version).toBe(7);
  expect((await db.meta.get(`unverified:${vaultId}:${good.id}`))?.value).toStrictEqual({
    item: bad,
  });
});
it("quarantines a rejected page, keeps its good history, and continues with later events", async () => {
  const db = store();
  const transport = server();
  const good = encrypted();
  await db.apply(await transport.push({ id: good.revisionId, item: good, baseVersion: 0 }));
  const bad = encrypted(good.id);
  await transport.push({ id: bad.revisionId, item: bad, baseVersion: 1 });
  const other = encrypted();
  await transport.push({ id: other.revisionId, item: other, baseVersion: 0 });
  const validate = async (item: EncryptedItem) => item.revisionId !== bad.revisionId;
  await synchronize(db, transport, undefined, validate);
  expect((await db.items.get(good.id))?.item).toStrictEqual(good);
  expect((await db.items.get(other.id))?.item).toStrictEqual(other);
  expect(await db.revisions.get(good.revisionId)).toBeDefined();
  expect(await db.revisions.get(bad.revisionId)).toBeUndefined();
  expect((await db.meta.get(`quarantine:${vaultId}:${good.id}`))?.value).toMatchObject({
    item: bad,
    version: 2,
  });
  expect((await db.meta.get("cursor"))?.value).toBe(3); // The preserved good snapshot can replace the rejected server head on the next save.
  const repaired = encrypted(good.id);
  await db.save(repaired);
  await synchronize(db, transport, undefined, validate);
  expect(await db.queue.count()).toBe(0);
  expect(transport.items.get(good.id)?.item).toStrictEqual(repaired);
  expect(await db.meta.get(`quarantine:${vaultId}:${good.id}`)).toBeUndefined();
});
it("keeps a pending edit when a rejected conflict is quarantined and permits retry", async () => {
  const db = store();
  const transport = server();
  const local = encrypted();
  const bad = encrypted(local.id);
  await transport.push({ id: bad.revisionId, item: bad, baseVersion: 0 });
  await db.save(local);
  const validate = async (item: EncryptedItem) => item.revisionId !== bad.revisionId;
  await synchronize(db, transport, undefined, validate);
  expect((await db.items.get(local.id))?.item).toStrictEqual(local);
  expect((await db.queue.get(local.revisionId))?.baseVersion).toBe(1);
  expect((await db.revisions.get(local.revisionId))?.baseVersion).toBe(1);
  expect(await db.conflicts.count()).toBe(0);
  await synchronize(db, transport, undefined, validate);
  expect(await db.queue.count()).toBe(0);
  expect(transport.items.get(local.id)?.item).toStrictEqual(local);
});
it("does not advance the cursor or overwrite data when quarantine persistence fails", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  await db.save(item);
  const bad = encrypted();
  await transport.push({ id: bad.revisionId, item: bad, baseVersion: 0 });
  db.meta.hook("creating", failQuarantineWrite);
  try {
    await expect(synchronize(db, transport, undefined, async () => false)).rejects.toThrow(
      "disk full",
    );
  } finally {
    db.meta.hook("creating").unsubscribe(failQuarantineWrite);
  }
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect(await db.items.get(bad.id)).toBeUndefined();
  expect(await db.meta.get("cursor")).toBeUndefined();
});
it("acknowledges a queued update already received through the realtime channel", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  const event = await transport.push({ id: item.revisionId, item, baseVersion: 0 });
  await db.apply(event);
  await synchronize(db, transport);
  expect(await db.queue.count()).toBe(0);
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect((await db.meta.get("cursor"))?.value).toBe(event.cursor);
  expect(transport.events).toHaveLength(1);
});
it("retains the outbox if persisting an acknowledgement fails", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  db.revisions.hook("updating", failPersistence);
  try {
    await expect(synchronize(db, transport)).rejects.toThrow("disk full");
  } finally {
    db.revisions.hook("updating").unsubscribe(failPersistence);
  }
  expect((await db.items.get(item.id))?.version).toBe(0);
  expect((await db.revisions.get(item.revisionId))?.version).toBeUndefined();
  expect(await db.queue.count()).toBe(1);
  expect((await db.meta.get(`sync-head:${item.vaultId}`))?.value).toBeUndefined();
  await synchronize(db, transport);
  expect(await db.queue.count()).toBe(0);
  expect(transport.events).toHaveLength(1);
});
it("rejects replaying an old ciphertext as a newer conflict without losing the local edit", async () => {
  const db = store();
  const item = encrypted();
  await db.apply({ item, mutationId: item.revisionId, cursor: 1, version: 1 });
  const local = { ...item, revisionId: crypto.randomUUID() };
  await db.save(local);
  await expect(
    synchronize(db, {
      ...server(),
      async push() {
        throw new ApiError(409, { item, version: 2 });
      },
    }),
  ).rejects.toThrow("再送");
  expect(await db.conflicts.count()).toBe(0);
  expect((await db.items.get(item.id))?.item).toStrictEqual(local);
  expect((await db.queue.toArray())[0].item).toStrictEqual(local);
});
it("detects history missing an acknowledged update across retries and reopening", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  const stale = {
    ...transport,
    async pull(cursor: number) {
      return { events: [], cursor, more: false };
    },
  };
  await expect(synchronize(db, stale)).rejects.toThrow("欠落");
  expect(await db.queue.count()).toBe(0);
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
  expect((await db.revisions.get(item.revisionId))?.version).toBe(1);
  expect((await db.meta.get("cursor"))?.value).toBeUndefined();
  db.close();
  await db.open();
  await expect(synchronize(db, stale)).rejects.toThrow("欠落");
  await synchronize(db, transport);
  expect((await db.meta.get("cursor"))?.value).toBe(1);
  expect(transport.events).toHaveLength(1);
});
const failQuarantineWrite = (key: string) => {
  if (key.startsWith("quarantine:")) throw new Error("disk full");
};
const failPersistence = () => {
  throw new DOMException("disk full", "QuotaExceededError");
};

it("preserves an offline edit separately when a verified terminal conflict retires its page", async () => {
  const db = store();
  const transport = server();
  const trash = { ...encrypted(), deleted: true };
  await db.apply(await transport.push({ id: trash.revisionId, item: trash, baseVersion: 0 }));
  const local = encrypted(trash.id);
  await db.save(local);
  const terminal = encrypted(trash.id);
  terminal.deleted = true;
  terminal.navigation = { ...terminal.content, purged: true };
  await transport.push({ id: terminal.revisionId, item: terminal, baseVersion: 1 });
  await synchronize(
    db,
    { push: (mutation) => transport.push(mutation) },
    undefined,
    async () => "unauthenticated",
  );
  expect(await db.queue.get(local.revisionId)).toBeDefined();
  await synchronize(
    db,
    { push: (mutation) => transport.push(mutation) },
    undefined,
    async () => true,
  );
  expect(await db.queue.count()).toBe(0);
  expect(await db.conflicts.count()).toBe(0);
  expect((await db.meta.get(`purged-draft:${vaultId}:${trash.id}`))?.value).toMatchObject({
    item: local,
  });
  expect((await db.items.get(trash.id))?.item).toStrictEqual(terminal);
  await expect(db.save(local)).rejects.toThrow("完全削除");
});
