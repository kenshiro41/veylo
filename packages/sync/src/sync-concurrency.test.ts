import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { type Mutation, encryptedItemSchema } from "@veylo/shared";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../tests/fixtures/required";
import { synchronize, withSyncLock } from "./index";
import { registerFixtureHooks, encrypted, server, store } from "./sync.fixture";
registerFixtureHooks();
it.for([
  {
    kind: "mismatch",
    expectedError: "同期カーソルがイベントと一致しません",
    expectedCount: 0,
    build: async () => {
      const item = encrypted();
      return {
        events: [{ item, mutationId: item.revisionId, cursor: 2, version: 1 }],
        cursor: 3,
      };
    },
  },
  {
    kind: "duplicate",
    expectedError: "同期イベントの順序が不正です",
    expectedCount: 1,
    build: async () => {
      const item = encrypted();
      const event = { item, mutationId: item.revisionId, cursor: 2, version: 1 };
      return { events: [event, event], cursor: 2 };
    },
  },
  {
    kind: "beyond",
    expectedError: "不正な同期イベント",
    expectedCount: 0,
    build: async () => {
      const item = encrypted();
      const event = { item, mutationId: item.revisionId, cursor: 2, version: 1 };
      return { events: [{ ...event, cursor: 3 }, event], cursor: 2 };
    },
  },
  {
    kind: "unknown-vault",
    expectedError: "不正な同期イベント",
    expectedCount: 0,
    build: async (db: ReturnType<typeof store>) => {
      const item = encrypted();
      await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
      return {
        events: [{ item, mutationId: item.revisionId, cursor: 2, version: 1 }],
        cursor: 2,
      };
    },
  },
])(
  "rejects a $kind pull page without advancing the persisted cursor",
  async ({ build, expectedCount, expectedError }) => {
    const db = store();
    await db.meta.put({ key: "cursor", value: 1 });
    const { events, cursor } = await build(db);
    await expect(
      synchronize(db, {
        ...server(),
        async pull() {
          return { events, cursor, more: false };
        },
      }),
    ).rejects.toThrow(expectedError);
    expect((await db.meta.get("cursor"))?.value).toBe(1);
    expect(await db.items.count()).toBe(expectedCount);
  },
);
it("serializes stream catch-up with synchronize using the browser-wide veylo-sync lock", async () => {
  let active = 0;
  let maxConcurrent = 0;
  let started!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runJob = () =>
    withSyncLock(async () => {
      active++;
      maxConcurrent = Math.max(maxConcurrent, active);
      started();
      await gate;
      active--;
    });
  const first = runJob();
  await entered;
  const jobs = [first, runJob(), runJob()];
  try {
    const locks = await navigator.locks.query();
    expect(locks.held?.filter((lock) => lock.name === "veylo-sync")).toHaveLength(1);
    expect(locks.pending?.filter((lock) => lock.name === "veylo-sync")).toHaveLength(2);
  } finally {
    release();
    await Promise.all(jobs);
  }
  expect(maxConcurrent).toBe(1);
});
it("serializes simultaneous synchronizations with the actual browser lock", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const transport = server();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const push = vi.fn(async (m: Mutation) => {
    started();
    await gate;
    return transport.push(m);
  });
  const first = synchronize(db, { ...transport, push });
  await entered;
  const second = synchronize(db, { ...transport, push });
  try {
    const locks = await navigator.locks.query();
    expect(locks.held?.filter((lock) => lock.name === "veylo-sync")).toHaveLength(1);
    expect(locks.pending?.filter((lock) => lock.name === "veylo-sync")).toHaveLength(1);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  expect(push).toHaveBeenCalledTimes(1);
  expect(transport.events).toHaveLength(1);
  expect(await db.queue.count()).toBe(0);
});
it("also synchronizes when the LockManager is unavailable", async () => {
  vi.stubGlobal("navigator", { locks: undefined });
  const db = store();
  await db.save(encrypted());
  await synchronize(db, server());
  expect(await db.queue.count()).toBe(0);
  expect((await db.meta.get("cursor"))?.value).toBe(1);
  vi.unstubAllGlobals();
});
it("rejects an unknown vault without discarding its pending change", async () => {
  const db = store();
  await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
  await db.save(encrypted());
  const transport = server();
  await expect(synchronize(db, transport)).rejects.toThrow("不正な保管庫");
  expect(await db.queue.count()).toBe(1);
  expect(transport.events).toHaveLength(0);
});
it("syncs notes while retaining retired vault data locally", async () => {
  const db = store();
  await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
  for (const item of legacyBackup.items) await db.save(v.parse(encryptedItemSchema, item));
  const transport = server();
  await synchronize(db, transport);
  const notesId = requireValue(legacyBackup.bundle.vaults.find((row) => row.kind === "notes")).id;
  expect(transport.events).toHaveLength(1);
  expect(transport.events[0].item.vaultId).toBe(notesId);
  expect(await db.items.count()).toBe(2);
  expect(await db.queue.count()).toBe(1);
});
it("advances the personal cursor through historical retired-vault events", async () => {
  const db = store();
  await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
  const notesId = requireValue(legacyBackup.bundle.vaults.find((row) => row.kind === "notes")).id;
  const retired = v.parse(
    encryptedItemSchema,
    legacyBackup.items.find((item) => item.vaultId !== notesId),
  );
  const transport = server();
  await transport.push({ id: retired.revisionId, baseVersion: 0, item: retired });
  const note = encryptedItem({ vaultId: notesId });
  await db.save(note);
  await synchronize(db, transport, notesId);
  expect((await db.meta.get("cursor"))?.value).toBe(2);
  expect((await db.items.get(note.id))?.item).toStrictEqual(note);
  expect((await db.items.get(retired.id))?.item).toStrictEqual(retired);
  expect(await db.queue.count()).toBe(0);
});
it("keeps encrypted offline edits and coalesces pending updates without losing history", async () => {
  const db = store();
  const a = encrypted();
  const b = { ...a, revisionId: crypto.randomUUID() };
  await db.save(a);
  await db.save(b);
  expect(await db.queue.count()).toBe(1);
  expect(await db.revisions.count()).toBe(2);
  expect((await db.items.get(a.id))?.item).toStrictEqual(b);
  const transport = server();
  await synchronize(db, transport);
  expect(await db.queue.count()).toBe(0);
  expect(transport.events[0].item).toStrictEqual(b);
});
it("retries the same mutation after a lost response without duplicate events", async () => {
  const db = store();
  const a = encrypted();
  await db.save(a);
  const transport = server();
  const flaky = {
    ...transport,
    push: vi
      .fn((m: Mutation) => transport.push(m))
      .mockImplementationOnce(async (m: Mutation) => {
        await transport.push(m);
        throw new TypeError("connection lost");
      }),
  };
  await expect(synchronize(db, flaky)).rejects.toThrow("connection lost");
  expect(await db.queue.count()).toBe(1);
  await synchronize(db, flaky);
  expect(transport.events).toHaveLength(1);
  expect(await db.queue.count()).toBe(0);
});
it("propagates tombstones and incremental cursors to a second device", async () => {
  const a = store();
  const b = store();
  const transport = server();
  const item = encrypted();
  await a.save(item);
  await synchronize(a, transport);
  await synchronize(b, transport);
  await a.save({ ...item, deleted: true, revisionId: crypto.randomUUID() });
  await synchronize(a, transport);
  await synchronize(b, transport);
  expect((await b.items.get(item.id))?.item.deleted).toBe(true);
  expect((await b.meta.get("cursor"))?.value).toBe(2);
});
it("preserves both versions of simultaneous edits and blocks automatic overwrite", async () => {
  const a = store();
  const b = store();
  const transport = server();
  const item = encrypted();
  await a.save(item);
  await synchronize(a, transport);
  await synchronize(b, transport);
  const local = { ...item, revisionId: crypto.randomUUID() };
  const remote = { ...item, revisionId: crypto.randomUUID() };
  await a.save(local);
  await b.save(remote);
  await synchronize(a, transport);
  await synchronize(b, transport);
  const conflict = await b.conflicts.get(item.id);
  expect(conflict?.local).toStrictEqual(remote);
  expect(conflict?.remote).toStrictEqual(local);
  expect(await b.queue.count()).toBe(1);
  await synchronize(b, transport);
  expect(transport.events).toHaveLength(2);
});
it("rebases an edit made while its previous revision is in flight", async () => {
  const db = store();
  const transport = server();
  const a = encrypted();
  const b = { ...a, revisionId: crypto.randomUUID() };
  await db.save(a);
  await synchronize(db, {
    ...transport,
    push: vi
      .fn((m: Mutation) => transport.push(m))
      .mockImplementationOnce(async (m: Mutation) => {
        const event = await transport.push(m);
        await db.save(b);
        return event;
      }),
  });
  const queue = await db.queue.toArray();
  expect(queue).toHaveLength(1);
  expect(queue[0].baseVersion).toBe(1);
  await synchronize(db, transport);
  expect(transport.items.get(a.id)?.item).toStrictEqual(b);
});
it("accepts historical pull events after multiple acknowledged pushes", async () => {
  const db = store();
  const transport = server();
  const a = encrypted();
  await db.save(a);
  await synchronize(db, transport);
  await db.meta.put({ key: "cursor", value: 0 });
  await db.save({ ...a, revisionId: crypto.randomUUID() });
  await synchronize(db, transport);
  expect((await db.items.get(a.id))?.version).toBe(2);
});
it("rejects a cursor rollback and a non-progressing page", async () => {
  const db = store();
  await db.meta.put({ key: "cursor", value: 10 });
  const transport = server();
  await expect(
    synchronize(db, {
      ...transport,
      async pull() {
        return { events: [], cursor: 9, more: false };
      },
    }),
  ).rejects.toThrow("巻き戻し");
  await expect(
    synchronize(db, {
      ...transport,
      async pull() {
        return { events: [], cursor: 10, more: true };
      },
    }),
  ).rejects.toThrow("同期カーソルの巻き戻しを検出しました");
});
