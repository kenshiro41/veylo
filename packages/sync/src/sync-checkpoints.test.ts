import { expect, it } from "vite-plus/test";
import { ApiError } from "@veylo/api-client";
import { encryptedItem } from "../../../tests/fixtures/encrypted";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { synchronize } from "./index";
import { registerFixtureHooks, encrypted, server, store } from "./sync.fixture";
registerFixtureHooks();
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
  expect((await db.items.get(item.id))?.item).toStrictEqual(item);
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
function withConflictMismatch<T extends { id: string; vaultId: string }>(
  item: T,
  field: "item" | "vault",
): T {
  return {
    ...item,
    ...(field === "item" ? { id: crypto.randomUUID() } : { vaultId: crypto.randomUUID() }),
  };
}

function tamperPushEvent<
  T extends {
    mutationId: string;
    version: number;
    item: { id: string; revisionId: string; vaultId: string; content: { data: string } };
  },
>(event: T, field: "mutation" | "revision" | "item" | "version" | "ciphertext" | "vault"): T {
  if (field === "mutation") event.mutationId = crypto.randomUUID();
  if (field === "revision") event.item = { ...event.item, revisionId: crypto.randomUUID() };
  if (field === "item") event.item = { ...event.item, id: crypto.randomUUID() };
  if (field === "version") event.version++;
  if (field === "ciphertext") {
    event.item = { ...event.item, content: { ...event.item.content, data: "AQAB" } };
  }
  if (field === "vault") event.item = { ...event.item, vaultId: crypto.randomUUID() };
  return event;
}

function createFlakyPaginatedPull<T extends { revisionId: string }>(a: T, b: T, cursors: number[]) {
  let fail = true;
  return async (cursor: number) => {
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
  };
}

it.for(["item", "vault"] as const)(
  "rejects a conflict for a different %s without replacing local data",
  async (field) => {
    const db = store();
    const item = encrypted();
    await db.save(item);
    const remote = withConflictMismatch(item, field);
    await expect(
      synchronize(
        db,
        {
          ...server(),
          async push() {
            throw new ApiError(409, { item: remote, version: 1 });
          },
        },
        undefined,
        async () => "unauthenticated",
      ),
    ).rejects.toThrow("一致");
    expect((await db.items.get(item.id))?.item).toStrictEqual(item);
    expect(await db.conflicts.count()).toBe(0);
    expect(await db.meta.get(`unverified:${remote.vaultId}:${remote.id}`)).toBeUndefined();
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
it.for(["mutation", "revision", "item", "version", "ciphertext", "vault"] as const)(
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
          return tamperPushEvent(await transport.push(m), field);
        },
      }),
    ).rejects.toThrow("一致");
    expect((await db.queue.toArray())[0]).toStrictEqual({
      id: item.revisionId,
      item,
      baseVersion: 0,
    });
    expect((await db.items.get(item.id))?.version).toBe(0);
  },
);
it("rejects an acknowledgement for an inconsistent queued revision", async () => {
  const db = store();
  const item = encrypted();
  await db.save(item);
  const id = crypto.randomUUID();
  const queued = { id, item, baseVersion: 0 };
  await db.queue.delete(item.revisionId);
  await db.queue.put(queued);
  await expect(
    synchronize(db, {
      async push() {
        return { item, mutationId: id, cursor: 1, version: 1 };
      },
    }),
  ).rejects.toThrow("一致");
  expect(await db.queue.toArray()).toStrictEqual([queued]);
  expect((await db.items.get(item.id))?.version).toBe(0);
});
it("skips a queued snapshot superseded by an edit before its turn to send", async () => {
  const db = store();
  for (let i = 0; i < 5; i++) await db.save(encrypted());
  const pending = await db.queue.toArray();
  const edited = { ...pending[4].item, revisionId: crypto.randomUUID() };
  const transport = server();
  let edit: ReturnType<typeof db.save> | undefined;
  let active = 0;
  let peak = 0;
  await synchronize(db, {
    ...transport,
    async push(m) {
      peak = Math.max(peak, ++active);
      edit ??= db.save(edited);
      await edit;
      const event = await transport.push(m);
      active--;
      return event;
    },
  });
  expect(peak).toBe(4);
  expect(transport.events).toHaveLength(4);
  expect((await db.queue.toArray())[0].item).toStrictEqual(edited);
  await synchronize(db, transport);
  expect(transport.events.at(-1)?.item).toStrictEqual(edited);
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
  for (const [data, expectedError] of [
    [{}, expect.objectContaining({ name: "ValiError" })],
    [{ item, version: 3 }, "同期バージョンの巻き戻し"],
    [{ item: remote, version: 3 }, "同期バージョンの巻き戻し"],
  ] as const) {
    await expect(
      synchronize(db, {
        ...transport,
        async push() {
          throw new ApiError(409, data);
        },
      }),
    ).rejects.toThrow(expectedError);
    expect(await db.conflicts.count()).toBe(0);
    expect((await db.queue.toArray())[0].item).toStrictEqual(local);
    expect((await db.items.get(item.id))?.item).toStrictEqual(local);
  }
});
it("consumes every page and resumes from the last committed cursor after a pull failure", async () => {
  const db = store();
  const a = encrypted();
  const b = encrypted();
  const transport = server();
  const cursors: number[] = [];
  const paginated = {
    ...transport,
    pull: createFlakyPaginatedPull(a, b, cursors),
  };
  await expect(synchronize(db, paginated)).rejects.toThrow("offline");
  expect((await db.meta.get("cursor"))?.value).toBe(1);
  expect(await db.items.count()).toBe(1);
  await synchronize(db, paginated);
  expect(cursors).toStrictEqual([0, 1, 1]);
  expect((await db.meta.get("cursor"))?.value).toBe(2);
  expect((await db.items.get(b.id))?.item).toStrictEqual(b);
});
it("validates successive revisions of an item against the earlier applied state", async () => {
  const db = store();
  const first = encrypted();
  const second = encrypted(first.id);
  const transport = server();
  await transport.push({ id: first.revisionId, baseVersion: 0, item: first });
  await transport.push({ id: second.revisionId, baseVersion: 1, item: second });
  const seen: (string | undefined)[] = [];
  await synchronize(db, transport, undefined, async (item) => {
    seen.push((await db.items.get(item.id))?.item.revisionId);
  });
  expect(seen).toStrictEqual([undefined, first.revisionId]);
  expect((await db.items.get(first.id))?.item).toStrictEqual(second);
  expect((await db.meta.get("cursor"))?.value).toBe(2);
});
