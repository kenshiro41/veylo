import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalStore } from "@veylo/storage";
import { ApiError } from "@veylo/api-client";
import {
  encryptedItemSchema,
  type EncryptedItem,
  type Mutation,
  type SyncEvent,
} from "@veylo/shared";
import { synchronize } from "./index";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { encryptedItem } from "../../../tests/fixtures/encrypted";

const vaultId = crypto.randomUUID();
const encrypted = (id: string = crypto.randomUUID()) =>
  encryptedItem({ id, vaultId, updatedAt: Date.now() });
function server() {
  const events: SyncEvent[] = [];
  const items = new Map<string, SyncEvent>();
  return {
    events,
    items,
    async push(m: Mutation) {
      const retry = events.find((e) => e.mutationId === m.id);
      if (retry) return retry;
      const current = items.get(m.item.id);
      if ((current?.version ?? 0) !== m.baseVersion)
        throw new ApiError(409, { item: current!.item, version: current!.version });
      const event = {
        cursor: events.length + 1,
        mutationId: m.id,
        version: m.baseVersion + 1,
        item: m.item,
      };
      events.push(event);
      items.set(m.item.id, event);
      return event;
    },
    async pull(cursor: number) {
      const page = events.filter((e) => e.cursor > cursor);
      return { events: page, cursor: page.at(-1)?.cursor ?? cursor, more: false };
    },
  };
}
const stores: LocalStore[] = [];
function store() {
  const db = new LocalStore(`veylo-test-${crypto.randomUUID()}`);
  stores.push(db);
  return db;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const db of stores.splice(0)) await db.delete();
});

describe("sync trust boundaries and recovery", () => {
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
    const validate = async (item: EncryptedItem) =>
      item.revisionId === bad.revisionId ? ("unauthenticated" as const) : true;
    await synchronize(db, transport, undefined, validate);
    expect(await db.items.get(good.id)).toEqual({ id: good.id, item: local, version: 1 });
    expect(await db.queue.toArray()).toEqual(queued);
    expect((await db.meta.get(`sync-head:${vaultId}`))?.value).toBe(1);
    expect((await db.meta.get("cursor"))?.value).toBe(2);
    expect(await db.revisions.get(bad.revisionId)).toBeUndefined();
    expect(await db.conflicts.count()).toBe(0);
    const repaired = encrypted(good.id);
    const repair = { item: repaired, mutationId: repaired.revisionId, version: 3, cursor: 3 };
    transport.events.push(repair);
    transport.items.set(good.id, repair);
    await synchronize(db, transport, undefined, validate);
    expect((await db.conflicts.get(good.id))?.remote).toEqual(repaired);
    expect((await db.conflicts.get(good.id))?.version).toBe(3);
    expect(await db.queue.toArray()).toEqual(queued);
    expect((await db.meta.get(`unverified:${vaultId}:${good.id}`))?.value).toEqual({ item: bad });
  });

  it.each(["pull", "conflict"])(
    "keeps the cursor, trusted state and outbox if an unauthenticated %s cannot be persisted",
    async (channel) => {
      const db = store();
      const transport = server();
      const bad = encrypted();
      await transport.push({ id: bad.revisionId, item: bad, baseVersion: 0 });
      if (channel === "conflict") await db.save(encrypted(bad.id));
      const before = await db.items.toArray();
      const queued = await db.queue.toArray();
      const fail = (key: string) => {
        if (key.startsWith("unverified:")) throw new Error("disk full");
      };
      db.meta.hook("creating", fail);
      try {
        await expect(
          synchronize(db, transport, undefined, async () => "unauthenticated"),
        ).rejects.toThrow("disk full");
      } finally {
        db.meta.hook("creating").unsubscribe(fail);
      }
      expect(await db.items.toArray()).toEqual(before);
      expect(await db.queue.toArray()).toEqual(queued);
      expect(await db.meta.toArray()).toEqual([]);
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
    expect(await db.queue.toArray()).toEqual(queued);
    expect((await db.items.get(good.id))?.version).toBe(7);
    expect((await db.meta.get(`unverified:${vaultId}:${good.id}`))?.value).toEqual({ item: bad });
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
    expect((await db.items.get(good.id))?.item).toEqual(good);
    expect((await db.items.get(other.id))?.item).toEqual(other);
    expect(await db.revisions.get(good.revisionId)).toBeDefined();
    expect(await db.revisions.get(bad.revisionId)).toBeUndefined();
    expect((await db.meta.get(`quarantine:${vaultId}:${good.id}`))?.value).toMatchObject({
      item: bad,
      version: 2,
    });
    expect((await db.meta.get("cursor"))?.value).toBe(3);
    // The preserved good snapshot can replace the rejected server head on the next save.
    const repaired = encrypted(good.id);
    await db.save(repaired);
    await synchronize(db, transport, undefined, validate);
    expect(await db.queue.count()).toBe(0);
    expect(transport.items.get(good.id)?.item).toEqual(repaired);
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
    expect((await db.items.get(local.id))?.item).toEqual(local);
    expect((await db.queue.get(local.revisionId))?.baseVersion).toBe(1);
    expect(await db.conflicts.count()).toBe(0);
    await synchronize(db, transport, undefined, validate);
    expect(await db.queue.count()).toBe(0);
    expect(transport.items.get(local.id)?.item).toEqual(local);
  });

  it("does not advance the cursor or overwrite data when quarantine persistence fails", async () => {
    const db = store();
    const transport = server();
    const item = encrypted();
    await db.save(item);
    const bad = encrypted();
    await transport.push({ id: bad.revisionId, item: bad, baseVersion: 0 });
    const fail = (key: string) => {
      if (key.startsWith("quarantine:")) throw new Error("disk full");
    };
    db.meta.hook("creating", fail);
    try {
      await expect(synchronize(db, transport, undefined, async () => false)).rejects.toThrow(
        "disk full",
      );
    } finally {
      db.meta.hook("creating").unsubscribe(fail);
    }
    expect((await db.items.get(item.id))?.item).toEqual(item);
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
    expect((await db.items.get(item.id))?.item).toEqual(item);
    expect((await db.meta.get("cursor"))?.value).toBe(event.cursor);
    expect(transport.events).toHaveLength(1);
  });

  it("retains the outbox if persisting an acknowledgement fails", async () => {
    const db = store();
    const item = encrypted();
    await db.save(item);
    const transport = server();
    const fail = () => {
      throw new DOMException("disk full", "QuotaExceededError");
    };
    db.revisions.hook("updating", fail);
    try {
      await expect(synchronize(db, transport)).rejects.toThrow("disk full");
    } finally {
      db.revisions.hook("updating").unsubscribe(fail);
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
    expect((await db.items.get(item.id))?.item).toEqual(local);
    expect((await db.queue.toArray())[0].item).toEqual(local);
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
    expect((await db.items.get(item.id))?.item).toEqual(item);
    expect((await db.revisions.get(item.revisionId))?.version).toBe(1);
    expect((await db.meta.get("cursor"))?.value).toBeUndefined();
    db.close();
    await db.open();
    await expect(synchronize(db, stale)).rejects.toThrow("欠落");
    await synchronize(db, transport);
    expect((await db.meta.get("cursor"))?.value).toBe(1);
    expect(transport.events).toHaveLength(1);
  });

  it("detects history missing a realtime update and isolates workspace checkpoints", async () => {
    const db = store();
    await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
    const workspaceId = crypto.randomUUID();
    const item = encryptedItem({ vaultId: workspaceId });
    const event = { item, mutationId: item.revisionId, cursor: 12, version: 1 };
    await db.apply(event);
    const transport = server();
    await synchronize(db, transport);
    expect((await db.meta.get("cursor"))?.value).toBe(0);
    await expect(synchronize(db, transport, workspaceId)).rejects.toThrow("欠落");
    expect((await db.meta.get(`cursor:${workspaceId}`))?.value).toBeUndefined();
    await synchronize(
      db,
      {
        ...transport,
        async pull() {
          return { events: [event], cursor: 12, more: false };
        },
      },
      workspaceId,
    );
    expect((await db.meta.get(`cursor:${workspaceId}`))?.value).toBe(12);
    expect((await db.meta.get("cursor"))?.value).toBe(0);
    expect((await db.items.get(item.id))?.item).toEqual(item);
  });

  it("rejects another workspace's pull event without changing either sync cursor", async () => {
    const db = store();
    const workspaceId = crypto.randomUUID();
    await db.meta.bulkPut([
      { key: "bundle", value: legacyBackup.bundle },
      { key: "cursor", value: 8 },
      { key: `cursor:${workspaceId}`, value: 2 },
    ]);
    const item = encrypted();
    await expect(
      synchronize(
        db,
        {
          ...server(),
          async pull(cursor) {
            expect(cursor).toBe(2);
            return {
              events: [{ item, mutationId: item.revisionId, cursor: 3, version: 1 }],
              cursor: 3,
              more: false,
            };
          },
        },
        workspaceId,
      ),
    ).rejects.toThrow("不正な同期イベント");
    expect((await db.meta.get(`cursor:${workspaceId}`))?.value).toBe(2);
    expect((await db.meta.get("cursor"))?.value).toBe(8);
    expect(await db.items.count()).toBe(0);
    expect(await db.revisions.count()).toBe(0);
  });

  it.each(["item", "vault"])(
    "rejects a conflict for a different %s without replacing local data",
    async (field) => {
      const db = store();
      const item = encrypted();
      await db.save(item);
      const remote = {
        ...item,
        ...(field === "item" ? { id: crypto.randomUUID() } : { vaultId: crypto.randomUUID() }),
      };
      await expect(
        synchronize(db, {
          ...server(),
          async push() {
            throw new ApiError(409, { item: remote, version: 1 });
          },
        }),
      ).rejects.toThrow("一致");
      expect((await db.items.get(item.id))?.item).toEqual(item);
      expect(await db.conflicts.count()).toBe(0);
      expect(await db.queue.count()).toBe(1);
    },
  );
  it("acknowledges a sent revision after its local item was removed without recreating it", async () => {
    const db = store();
    const item = encrypted();
    await db.save(item);
    const transport = server();
    await expect(
      synchronize(db, {
        ...transport,
        async push(m) {
          const event = await transport.push(m);
          await db.items.delete(item.id);
          return event;
        },
        async pull(cursor) {
          return { events: [], cursor, more: false };
        },
      }),
    ).rejects.toThrow("欠落");
    expect(await db.items.count()).toBe(0);
    expect(await db.queue.count()).toBe(0);
    expect((await db.revisions.get(item.revisionId))?.version).toBe(1);
  });

  it("retains an orphaned queued change when the server reports a conflict", async () => {
    const db = store();
    const item = encrypted();
    await db.save(item);
    await db.items.delete(item.id);
    await synchronize(db, {
      ...server(),
      async push() {
        throw new ApiError(409, { item, version: 1 });
      },
    });
    expect(await db.queue.count()).toBe(1);
    expect(await db.conflicts.count()).toBe(0);
  });
  it.each(["mutation", "revision", "item", "version", "ciphertext", "vault"])(
    "rejects a mismatched %s acknowledgement without losing the pending edit",
    async (field) => {
      const db = store();
      const item = encrypted();
      await db.save(item);
      const transport = server();
      await expect(
        synchronize(db, {
          ...transport,
          async push(m) {
            const event = await transport.push(m);
            if (field === "mutation") event.mutationId = crypto.randomUUID();
            if (field === "revision")
              event.item = { ...event.item, revisionId: crypto.randomUUID() };
            if (field === "item") event.item = { ...event.item, id: crypto.randomUUID() };
            if (field === "version") event.version++;
            if (field === "ciphertext")
              event.item = { ...event.item, content: { ...event.item.content, data: "AQAB" } };
            if (field === "vault") event.item = { ...event.item, vaultId: crypto.randomUUID() };
            return event;
          },
        }),
      ).rejects.toThrow("一致");
      expect((await db.queue.toArray())[0]).toEqual({ id: item.revisionId, item, baseVersion: 0 });
      expect((await db.items.get(item.id))?.version).toBe(0);
    },
  );

  it("skips a queued snapshot superseded by an edit before its turn to send", async () => {
    const db = store();
    const a = encrypted();
    const b = encrypted();
    await db.save(a);
    await db.save(b);
    const first = (await db.queue.toArray())[0];
    const second = first.item.id === a.id ? b : a;
    const edited = { ...second, revisionId: crypto.randomUUID() };
    const transport = server();
    await synchronize(db, {
      ...transport,
      async push(m) {
        await db.save(edited);
        return transport.push(m);
      },
    });
    expect(transport.events).toHaveLength(1);
    expect((await db.queue.toArray())[0].item).toEqual(edited);
    await synchronize(db, transport);
    expect(transport.events.at(-1)?.item).toEqual(edited);
    expect(await db.queue.count()).toBe(0);
  });

  it("rejects malformed and rolled-back conflicts and retains the local mutation", async () => {
    const db = store();
    const item = encrypted();
    await db.apply({ item, mutationId: item.revisionId, cursor: 4, version: 4 });
    const local = { ...item, revisionId: crypto.randomUUID() };
    await db.save(local);
    const transport = server();
    const remote = encrypted(item.id);
    for (const data of [{}, { item, version: 3 }, { item: remote, version: 3 }]) {
      await expect(
        synchronize(db, {
          ...transport,
          async push() {
            throw new ApiError(409, data);
          },
        }),
      ).rejects.toThrow();
      expect(await db.conflicts.count()).toBe(0);
      expect((await db.queue.toArray())[0].item).toEqual(local);
      expect((await db.items.get(item.id))?.item).toEqual(local);
    }
  });

  it("consumes every page and resumes from the last committed cursor after a pull failure", async () => {
    const db = store();
    const a = encrypted();
    const b = encrypted();
    const transport = server();
    const cursors: number[] = [];
    let fail = true;
    const paginated = {
      ...transport,
      async pull(cursor: number) {
        cursors.push(cursor);
        if (cursor === 1 && fail) {
          fail = false;
          throw new TypeError("offline");
        }
        const item = cursor === 0 ? a : b;
        const next = cursor + 1;
        return {
          events: [{ item, mutationId: item.revisionId, cursor: next, version: 1 }],
          cursor: next,
          more: cursor === 0,
        };
      },
    };
    await expect(synchronize(db, paginated)).rejects.toThrow("offline");
    expect((await db.meta.get("cursor"))?.value).toBe(1);
    expect(await db.items.count()).toBe(1);
    await synchronize(db, paginated);
    expect(cursors).toEqual([0, 1, 1]);
    expect((await db.meta.get("cursor"))?.value).toBe(2);
    expect((await db.items.get(b.id))?.item).toEqual(b);
  });

  it.each(["mismatch", "duplicate", "beyond", "unknown-vault"])(
    "rejects a %s pull page without advancing the persisted cursor",
    async (kind) => {
      const db = store();
      await db.meta.put({ key: "cursor", value: 1 });
      const item = encrypted();
      const event = { item, mutationId: item.revisionId, cursor: 2, version: 1 };
      let events = [event];
      let cursor = 2;
      if (kind === "mismatch") cursor = 3;
      if (kind === "duplicate") events = [event, event];
      if (kind === "beyond") events = [{ ...event, cursor: 3 }, event];
      if (kind === "unknown-vault")
        await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
      await expect(
        synchronize(db, {
          ...server(),
          async pull() {
            return { events, cursor, more: false };
          },
        }),
      ).rejects.toThrow();
      expect((await db.meta.get("cursor"))?.value).toBe(1);
      expect(await db.items.count()).toBe(kind === "duplicate" ? 1 : 0);
    },
  );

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
    vi.spyOn(navigator, "locks", "get").mockReturnValue(undefined as unknown as LockManager);
    const db = store();
    await db.save(encrypted());
    await synchronize(db, server());
    expect(await db.queue.count()).toBe(0);
    expect((await db.meta.get("cursor"))?.value).toBe(1);
  });
});
describe("local-first synchronization", () => {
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
    for (const item of legacyBackup.items) await db.save(item as EncryptedItem);
    const transport = server();
    await synchronize(db, transport);
    const notesId = legacyBackup.bundle.vaults.find((v) => v.kind === "notes")!.id;
    expect(transport.events).toHaveLength(1);
    expect(transport.events[0].item.vaultId).toBe(notesId);
    expect(await db.items.count()).toBe(2);
    expect(await db.queue.count()).toBe(1);
  });
  it("advances the personal cursor through historical retired-vault events", async () => {
    const db = store();
    await db.meta.put({ key: "bundle", value: legacyBackup.bundle });
    const notesId = legacyBackup.bundle.vaults.find((v) => v.kind === "notes")!.id;
    const retired = encryptedItemSchema.parse(
      legacyBackup.items.find((item) => item.vaultId !== notesId),
    );
    const transport = server();
    await transport.push({ id: retired.revisionId, baseVersion: 0, item: retired });
    const note = encryptedItem({ vaultId: notesId });
    await db.save(note);
    await synchronize(db, transport, notesId);
    expect((await db.meta.get("cursor"))?.value).toBe(2);
    expect((await db.items.get(note.id))?.item).toEqual(note);
    expect((await db.items.get(retired.id))?.item).toEqual(retired);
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
    expect((await db.items.get(a.id))?.item).toEqual(b);
    const transport = server();
    await synchronize(db, transport);
    expect(await db.queue.count()).toBe(0);
    expect(transport.events[0].item).toEqual(b);
  });
  it("retries the same mutation after a lost response without duplicate events", async () => {
    const db = store();
    const a = encrypted();
    await db.save(a);
    const transport = server();
    let lost = true;
    const flaky = {
      ...transport,
      async push(m: Mutation) {
        const result = await transport.push(m);
        if (lost) {
          lost = false;
          throw new TypeError("connection lost");
        }
        return result;
      },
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
    expect(conflict?.local).toEqual(remote);
    expect(conflict?.remote).toEqual(local);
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
    let changed = false;
    await synchronize(db, {
      ...transport,
      async push(m) {
        const event = await transport.push(m);
        if (!changed) {
          changed = true;
          await db.save(b);
        }
        return event;
      },
    });
    const queue = await db.queue.toArray();
    expect(queue).toHaveLength(1);
    expect(queue[0].baseVersion).toBe(1);
    await synchronize(db, transport);
    expect(transport.items.get(a.id)?.item).toEqual(b);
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
    ).rejects.toThrow();
  });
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
    await expect(db.apply({ ...transport.events[0], cursor: 2, version: 2 })).rejects.toThrow(
      "再送",
    );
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
});
