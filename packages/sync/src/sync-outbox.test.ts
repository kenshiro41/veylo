import { expect, it, vi } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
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
