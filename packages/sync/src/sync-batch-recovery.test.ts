import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { synchronize } from "./index";
import { encrypted, registerFixtureHooks, server, store } from "./sync.fixture";

registerFixtureHooks();

it("keeps the verified prefix and replays the uncommitted page safely", async () => {
  const db = store();
  const transport = server();
  const first = encrypted();
  const second = encrypted();
  const third = encrypted();
  const local = encrypted();
  await db.save(local);
  const queued = await db.queue.toArray();
  await transport.push({ id: first.revisionId, item: first, baseVersion: 0 });
  await transport.push({ id: second.revisionId, item: second, baseVersion: 0 });
  await transport.push({ id: third.revisionId, item: third, baseVersion: 0 });
  await db.meta.put({ key: "cursor", value: 0 });
  const pullOnly = { pull: transport.pull.bind(transport) };

  const validate = vi
    .fn<() => Promise<true>>()
    .mockImplementationOnce(async () => {
      await Promise.resolve();
      expect(validate).toHaveBeenCalledTimes(3);
      return true;
    })
    .mockRejectedValueOnce(new Error("validation interrupted"));
  await expect(synchronize(db, pullOnly, undefined, validate)).rejects.toThrow(
    "validation interrupted",
  );

  expect((await db.items.get(first.id))?.item).toStrictEqual(first);
  expect(await db.revisions.get(first.revisionId)).toMatchObject({ version: 1 });
  expect(await db.items.get(third.id)).toBeUndefined();
  expect(await db.items.get(second.id)).toBeUndefined();
  expect(await db.revisions.get(second.revisionId)).toBeUndefined();
  expect((await db.meta.get("cursor"))?.value).toBe(0);
  expect(await db.queue.toArray()).toStrictEqual(queued);

  db.close();
  await db.open();
  await synchronize(db, pullOnly, undefined, async () => true);
  expect((await db.items.get(second.id))?.item).toStrictEqual(second);
  expect((await db.meta.get("cursor"))?.value).toBe(3);
  expect(await db.revisions.count()).toBe(4);
  expect(await db.queue.toArray()).toStrictEqual(queued);
  expect(await db.conflicts.count()).toBe(0);
});

it("rolls back the entire validated batch on a later revision write failure", async () => {
  const db = store();
  const transport = server();
  const first = encrypted();
  const second = encrypted();
  await transport.push({ id: first.revisionId, item: first, baseVersion: 0 });
  await transport.push({ id: second.revisionId, item: second, baseVersion: 0 });
  await db.meta.put({ key: "cursor", value: 0 });
  const fail = failRevisionWriteForKey(second.revisionId);
  db.revisions.hook("creating", fail);
  onTestFinished(() => db.revisions.hook("creating").unsubscribe(fail));
  await expect(synchronize(db, transport)).rejects.toThrow("disk full");
  db.revisions.hook("creating").unsubscribe(fail);
  expect(await db.items.count()).toBe(0);
  expect(await db.revisions.count()).toBe(0);
  expect(await db.conflicts.count()).toBe(0);
  expect(await db.meta.toArray()).toStrictEqual([{ key: "cursor", value: 0 }]);

  await synchronize(db, transport);
  expect(await db.items.count()).toBe(2);
  expect(await db.revisions.count()).toBe(2);
  expect((await db.meta.get("cursor"))?.value).toBe(2);
});

function failRevisionWriteForKey(targetKey: string) {
  return (key: string) => {
    if (key === targetKey) throw new DOMException("disk full", "QuotaExceededError");
  };
}
