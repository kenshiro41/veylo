import { expect, it, onTestFinished } from "vite-plus/test";
import { createItem } from "@veylo/core";
import {
  decryptItem,
  decryptPageMetadata,
  generateRecoveryKey,
  setupSyncedVault,
  rotateVaultWithNewAccessKey,
  unlockWithAccessKey,
} from "@veylo/crypto";
import { navigationEvent, requireValue, type SyncEvent } from "@veylo/shared";
import { LocalStore } from "@veylo/storage";
import { synchronize } from "@veylo/sync";
import { pqNotesKey, resumePqNotes } from "./pq-notes.client";
import { encryptPage } from "./vault-stream.client";

async function setup(store: LocalStore) {
  const recoveryKey = generateRecoveryKey();
  const initial = await setupSyncedVault(recoveryKey);
  const vaultId = initial.bundle.vaults[0].id;
  const old = requireValue(initial.keys.get(vaultId));
  const next = await rotateVaultWithNewAccessKey(initial.bundle, vaultId, recoveryKey);
  const keys = await unlockWithAccessKey(next.bundle, next.vakBytes);
  const version = next.bundle.vaults[0].keyVersion;
  const marker = pqNotesKey(vaultId);
  await store.meta.bulkPut([
    { key: "bundle", value: next.bundle },
    { key: marker, value: version },
  ]);
  const page = createItem();
  const item = await encryptPage(old, { id: page.id, vaultId, keyVersion: 1, deleted: true }, page);
  const head = { item, version: 1, cursor: 1, mutationId: item.revisionId };
  const migration = {
    store,
    vaultId,
    version,
    runtime: { keys, writes: Promise.resolve(), dirtyPages: new Map<string, number>() },
    assertCurrent: () => {},
    validate: async () => {},
  };
  return { migration, old, head, page, marker };
}

function createToggleableSync(
  store: LocalStore,
  vaultId: string,
  events: SyncEvent[],
  isOffline: () => boolean,
) {
  return async () => {
    await synchronize(
      store,
      {
        pull: async (cursor) => ({
          events: events.slice(cursor),
          cursor: events.length,
          more: false,
        }),
        push: async (mutation) => {
          if (isOffline()) throw new TypeError("offline");
          const event = {
            item: mutation.item,
            version: mutation.baseVersion + 1,
            cursor: events.length + 1,
            mutationId: mutation.id,
          };
          events.push(event);
          return event;
        },
      },
      vaultId,
    );
  };
}

it("pulls an uncached tombstone and resumes the same encrypted outbox revision after interruption", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, old, head, page, marker } = await setup(store);
  const { vaultId, runtime } = migration;
  const events: SyncEvent[] = [head];
  let offline = true;
  const sync = createToggleableSync(store, vaultId, events, () => offline);
  await expect(resumePqNotes(migration, sync)).rejects.toThrow("offline");
  const pending = requireValue(await store.queue.toCollection().first());
  expect(pending.baseVersion).toBe(1);
  expect(await store.meta.get(marker)).toBeDefined();
  store.close();
  await store.open();
  offline = false;
  await resumePqNotes(migration, sync);
  expect(await store.meta.get(marker)).toBeUndefined();
  expect(await store.queue.count()).toBe(0);
  expect(events).toHaveLength(2);
  const { item } = events[1];
  expect(item.revisionId).toBe(pending.id);
  expect(item.deleted).toBe(true);
  const current = requireValue(runtime.keys.get(vaultId));
  expect(await decryptItem(current, item)).toStrictEqual(page);
  await expect(decryptItem(old, item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const ref = { ...item, navigation: requireValue(item.navigation) };
  expect(await decryptPageMetadata(current, ref)).toMatchObject({ id: page.id });
  await expect(decryptPageMetadata(old, ref)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await store.revisions.get(head.item.revisionId)).toMatchObject({ version: 1 });
});

it("preserves a concurrent local edit and does not report migration complete", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, head, page, marker } = await setup(store);
  await store.apply(head);
  const { vaultId, version, runtime } = migration;
  const draft = await encryptPage(
    requireValue(runtime.keys.get(vaultId)),
    { id: page.id, vaultId, keyVersion: version, deleted: false },
    { ...page, title: "unsent" },
  );
  await resumePqNotes(
    { ...migration, validate: () => store.save(draft, head.item.revisionId) },
    async () => {},
  );
  expect((await store.items.get(page.id))?.item).toStrictEqual(draft);
  expect((await store.queueByVault(vaultId)).map((row) => row.id)).toStrictEqual([
    draft.revisionId,
  ]);
  expect(await store.meta.get(marker)).toBeDefined();
});

it("waits for confirmed bodies, pending edits, conflicts and unverifiable data before clearing the marker", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, page, marker, head } = await setup(store);
  const { vaultId, version, runtime } = migration;
  const current = await encryptPage(
    requireValue(runtime.keys.get(vaultId)),
    { id: page.id, vaultId, keyVersion: version, deleted: false },
    page,
  );
  const event = { item: current, version: 2, cursor: 2, mutationId: current.revisionId };
  const navigation = navigationEvent(event);
  const resume = () => resumePqNotes(migration, async () => {});
  await store.meta.put({ key: `navigation:${vaultId}:${page.id}`, value: navigation });
  await resume();
  expect(await store.meta.get(marker)).toBeDefined();
  await store.apply(event);
  runtime.dirtyPages.set(page.id, 1);
  await resume();
  expect(await store.meta.get(marker)).toBeDefined();
  runtime.dirtyPages.clear();
  await store.conflicts.put({ id: page.id, local: current, remote: head.item, version: 3 });
  await resume();
  expect(await store.meta.get(marker)).toBeDefined();
  await store.conflicts.delete(page.id);
  const key = `unverified:${vaultId}:${page.id}`;
  await store.meta.put({ key, value: { item: head.item } });
  await resume();
  expect(await store.meta.get(marker)).toBeDefined();
  await store.meta.delete(key);
  await resume();
  expect(await store.meta.get(marker)).toBeUndefined();
});
