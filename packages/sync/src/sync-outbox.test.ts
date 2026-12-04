import { expect, it, vi } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
import { syncEvent } from "../../../tests/fixtures/encrypted";
import { synchronize } from "./index";
import { registerFixtureHooks, encrypted, server, store } from "./sync.fixture";
registerFixtureHooks();
it("does not acknowledge a failed request", async () => {
  const db = store();
  await db.save(encrypted());
  const transport = server();
  await expect(
    synchronize(db, {
      ...transport,
      async push() {
        throw new ApiError(401, {});
      },
    }),
  ).rejects.toThrow();
  expect(await db.queue.count()).toBe(1);
});
it("rejects replaying an acknowledged old ciphertext as a new version", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  await db.save(item);
  await synchronize(db, transport);
  await expect(db.apply({ ...transport.events[0], cursor: 2, version: 2 })).rejects.toThrow("再送");
});
it("rejects acknowledgements for a different mutation", async () => {
  const db = store();
  const transport = server();
  await db.save(encrypted());
  await expect(
    synchronize(db, {
      ...transport,
      async push(m) {
        return { ...(await transport.push(m)), mutationId: crypto.randomUUID() };
      },
    }),
  ).rejects.toThrow("一致");
  expect(await db.queue.count()).toBe(1);
});

it("syncs an existing outbox when the browser lock API is absent", async () => {
  const db = store();
  const transport = server();
  const item = encrypted();
  await db.save(item);
  vi.stubGlobal("navigator", null);
  try {
    await synchronize(db, transport);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(transport.events.map((event) => event.item)).toEqual([item]);
  expect(await db.queue.count()).toBe(0);
});

it("keeps the outbox entry until ACK completes and resends the exact same mutation ID", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  const seenIds: string[] = [];
  let inFlightOutbox = -1;
  let attempts = 0;

  for (let i = 0; i < 2; i++) {
    await expect(
      synchronize(db, {
        ...transport,
        async push(mutation) {
          seenIds.push(mutation.id);
          inFlightOutbox = await db.queue.count();
          if (++attempts === 1) throw new TypeError("network offline");
          throw new Error("timeout");
        },
      }),
    ).rejects.toThrow();
    expect(inFlightOutbox).toBe(1);
    expect(await db.queue.count()).toBe(1);
  }

  await synchronize(db, {
    ...transport,
    async push(mutation) {
      seenIds.push(mutation.id);
      inFlightOutbox = await db.queue.count();
      return transport.push(mutation);
    },
  });
  expect(inFlightOutbox).toBe(1);
  expect(seenIds).toEqual([item.revisionId, item.revisionId, item.revisionId]);
  expect(await db.queue.count()).toBe(0);
  expect(transport.events).toHaveLength(1);
});

it("never rewinds a newer item version or rebased queue entry on a delayed ACK", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const later = { ...item, revisionId: crypto.randomUUID() };
  const transport = server();

  await synchronize(db, {
    async push(mutation) {
      const event = await transport.push(mutation);
      await db.save(later);
      await db.quarantine(encrypted(item.id), 3);
      return event;
    },
  });

  expect((await db.items.get(item.id))?.version).toBe(3);
  expect((await db.queue.get(later.revisionId))?.baseVersion).toBe(3);
  expect((await db.revisions.get(later.revisionId))?.baseVersion).toBe(3);
  expect((await db.revisions.get(later.revisionId))?.historyOrder[1]).toBe(3);
});

it.each([
  { sentBase: 3, currentBase: 3 },
  { sentBase: 1, currentBase: 3 },
  { sentBase: 3, currentBase: null },
])(
  "rejects a rolled-back conflict against sent base $sentBase and current base $currentBase",
  async ({ sentBase, currentBase }) => {
    const db = store();
    const item = encrypted();
    await db.items.put({ id: item.id, item, version: 0, localOrder: 0 });
    await db.queue.put({ id: item.revisionId, item, baseVersion: sentBase });
    await db.save({ ...item, revisionId: crypto.randomUUID() });
    const queued = (await db.queue.toArray())[0];
    const remote = encrypted(item.id);
    await expect(
      synchronize(db, {
        async push(mutation) {
          expect(mutation.baseVersion).toBe(sentBase);
          if (currentBase === null) await db.queue.delete(mutation.id);
          else await db.queue.update(mutation.id, { baseVersion: currentBase });
          throw new ApiError(409, { item: remote, version: 2 });
        },
      }),
    ).rejects.toThrow("巻き戻し");
    expect(await db.conflicts.count()).toBe(0);
    expect((await db.items.get(item.id))?.item).toEqual(queued.item);
    expect((await db.items.get(item.id))?.version).toBe(0);
    expect(await db.revisions.count()).toBe(1);
    expect((await db.queue.get(queued.id))?.baseVersion).toBe(currentBase ?? undefined);
  },
);

it.each([
  { version: 3, sameRevision: true, accepted: true },
  { version: 3, sameRevision: false, accepted: false },
  { version: 4, sameRevision: false, accepted: true },
])(
  "validates a conflict at version $version (same revision: $sameRevision)",
  async ({ version, sameRevision, accepted }) => {
    const db = store();
    const confirmed = encrypted();
    await db.apply(syncEvent(confirmed, 3));
    await db.save(encrypted(confirmed.id));
    const remote = sameRevision ? confirmed : encrypted(confirmed.id);
    const queue = await db.queue.toArray();
    const items = await db.items.toArray();
    const revisions = await db.revisions.toArray();
    const sync = synchronize(db, {
      async push() {
        throw new ApiError(409, { item: remote, version });
      },
    });
    if (accepted) {
      await sync;
      expect(await db.conflicts.get(confirmed.id)).toMatchObject({ remote, version });
    } else {
      await expect(sync).rejects.toThrow("差し替え");
      expect(await db.conflicts.count()).toBe(0);
    }
    expect(await db.queue.toArray()).toEqual(queue);
    expect(await db.items.toArray()).toEqual(items);
    expect(await db.revisions.toArray()).toEqual(revisions);
  },
);

it("rejects an ACK for a version already confirmed with a different revision", async () => {
  const db = store();
  const draft = encrypted();
  await db.save(draft);
  const remote = encrypted(draft.id);
  await expect(
    synchronize(db, {
      async push(mutation) {
        await db.apply(syncEvent(remote, 1));
        return syncEvent(mutation.item, 1);
      },
    }),
  ).rejects.toThrow("差し替え");
  expect(await db.queue.toArray()).toEqual([{ id: draft.revisionId, baseVersion: 0, item: draft }]);
  expect(await db.conflicts.get(draft.id)).toMatchObject({ remote, version: 1 });
  expect((await db.revisions.get(remote.revisionId))?.version).toBe(1);
  expect((await db.revisions.get(draft.revisionId))?.version).toBeUndefined();
  expect((await db.items.get(draft.id))?.item).toEqual(draft);
});

it("rejects an unknown future ACK for a normal pending mutation", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  await expect(
    synchronize(db, {
      async push() {
        return syncEvent(item, 3);
      },
    }),
  ).rejects.toThrow("一致");
  expect(await db.queue.count()).toBe(1);
  expect((await db.revisions.get(item.revisionId))?.version).toBeUndefined();
});

it("accepts the exact replay of a previously sent mutation after quarantine rebases it", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  const event = await transport.push({ id: item.revisionId, item, baseVersion: 0 });
  const bad = encrypted(item.id);
  await db.quarantine(bad, 2);
  expect((await db.queue.get(item.revisionId))?.baseVersion).toBe(2);
  await synchronize(db, {
    async push() {
      return event;
    },
  });
  expect(await db.queue.count()).toBe(0);
  expect((await db.items.get(item.id))?.version).toBe(2);
  expect((await db.revisions.get(item.revisionId))?.version).toBe(1);
  expect((await db.meta.get(`quarantine:${item.vaultId}:${item.id}`))?.value).toEqual({
    item: bad,
    version: 2,
  });
});

it("validates replay ACK versions against missing, confirmed, legacy, and uninitialized revisions", async () => {
  const missingRevisionItem = encrypted();
  const dbMissing = store();
  await dbMissing.queue.put({
    id: missingRevisionItem.revisionId,
    baseVersion: 2,
    item: missingRevisionItem,
  });
  await expect(
    synchronize(dbMissing, {
      async push() {
        return syncEvent(missingRevisionItem, 1);
      },
    }),
  ).rejects.toThrow("一致");

  const confirmedItem = encrypted();
  const dbConfirmed = store();
  await dbConfirmed.save(confirmedItem);
  await dbConfirmed.queue.update(confirmedItem.revisionId, { baseVersion: 2 });
  await dbConfirmed.revisions.update(confirmedItem.revisionId, { version: 1 });
  await expect(
    synchronize(dbConfirmed, {
      async push() {
        return syncEvent(confirmedItem, 2);
      },
    }),
  ).rejects.toThrow("一致");
  await synchronize(dbConfirmed, {
    async push() {
      return syncEvent(confirmedItem, 1);
    },
  });
  expect(await dbConfirmed.queue.count()).toBe(0);

  const legacyNullInitialItem = encrypted();
  const dbLegacy = store();
  await dbLegacy.save(legacyNullInitialItem);
  await dbLegacy.queue.update(legacyNullInitialItem.revisionId, { baseVersion: 2 });
  await dbLegacy.revisions.update(legacyNullInitialItem.revisionId, { initialBaseVersion: null });
  await synchronize(dbLegacy, {
    async push() {
      return syncEvent(legacyNullInitialItem, 1);
    },
  });
  expect(await dbLegacy.queue.count()).toBe(0);

  const uninitializedItem = encrypted();
  const dbUninitialized = store();
  await dbUninitialized.save(uninitializedItem);
  await dbUninitialized.queue.update(uninitializedItem.revisionId, { baseVersion: 2 });
  await dbUninitialized.revisions.update(uninitializedItem.revisionId, {
    initialBaseVersion: undefined,
  });
  await expect(
    synchronize(dbUninitialized, {
      async push() {
        return syncEvent(uninitializedItem, 1);
      },
    }),
  ).rejects.toThrow("一致");
});
