import { vi, expect, it, onTestFinished } from "vite-plus/test";
import { migratePersonalFiles } from "@/application/attachments/registered-attachment.client";
import {
  clonePage,
  editPage,
  loadPage,
  mergePage,
  pageDeleted,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { api } from "@veylo/api-client";
import { createItem } from "@veylo/core";
import {
  encryptAttachment,
  decryptAttachment,
  decryptItem,
  decryptPageMetadata,
  encryptItem,
  reencryptRevision,
  encryptPageMetadata,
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
    migrateFiles: async () => {},
    history: {
      pull: async (cursor: number) => ({ events: [] as SyncEvent[], cursor, more: false }),
      replaceRevision: async (event: SyncEvent) => event.cursor,
    },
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

it("preserves a CRDT tombstone across retries and a subsequent offline merge", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, old, head, page: initial, marker } = await setup(store);
  const { vaultId, runtime } = migration;
  const document = loadPage(initial, head.item.revisionId);
  const peer = clonePage(document);
  onTestFinished(() => peer.doc.destroy());
  editPage(peer, { ...initial, title: "offline edit" }, initial);
  editPage(document, initial, initial, true);
  const page = snapshotPage(document);
  document.doc.destroy();
  head.item = await encryptPage(old, { id: page.id, vaultId, keyVersion: 1, deleted: true }, page);
  head.mutationId = head.item.revisionId;
  const events: SyncEvent[] = [head];
  migration.history.pull = async () => ({ events, cursor: events.length, more: false });
  migration.history.replaceRevision = async (event) => {
    events[event.cursor - 1] = event;
    throw new TypeError("lost receipt");
  };
  const navKey = `navigation:${vaultId}:${page.id}`;
  await store.meta.put({ key: navKey, value: navigationEvent(head) });
  let offline = true;
  const sync = createToggleableSync(store, vaultId, events, () => offline);
  await expect(resumePqNotes(migration, sync)).rejects.toThrow("offline");
  const pending = requireValue(await store.queue.toCollection().first());
  expect(pending.baseVersion).toBe(1);
  expect(await store.meta.get(marker)).toBeDefined();
  store.close();
  await store.open();
  offline = false;
  await expect(resumePqNotes(migration, sync)).rejects.toThrow("lost receipt");
  expect(await store.meta.get(marker)).toBeDefined();
  const migrated = events[0].item;
  expect(await decryptItem(requireValue(runtime.keys.get(vaultId)), migrated)).toStrictEqual(page);
  await expect(decryptItem(old, migrated)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  store.close();
  await store.open();
  events[0].item = { ...migrated, content: head.item.content };
  await expect(resumePqNotes(migration, sync)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await store.meta.get(marker)).toBeDefined();
  events[0].item = migrated;
  await resumePqNotes(migration, sync);
  expect(events[0].item).toStrictEqual(migrated);
  expect(await store.meta.get(marker)).toBeUndefined();
  expect(await store.queue.count()).toBe(0);
  expect(events).toHaveLength(2);
  const { item } = events[1];
  expect(item.revisionId).toBe(pending.id);
  expect(item.deleted).toBe(true);
  const current = requireValue(runtime.keys.get(vaultId));
  const cached = (await store.meta.get(navKey))?.value;
  expect(cached).toMatchObject({ cursor: 1, version: 1, page: { keyVersion: migration.version } });
  const restored = await decryptItem(current, item);
  expect(restored).toStrictEqual(page);
  const reopened = loadPage(restored, item.revisionId);
  onTestFinished(() => reopened.doc.destroy());
  expect(mergePage(reopened, peer)).toBe(true);
  expect(readPage(reopened).title).toBe("offline edit");
  expect(pageDeleted(reopened)).toBe(true);
  await expect(decryptItem(old, item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const ref = { ...item, navigation: requireValue(item.navigation) };
  expect(await decryptPageMetadata(current, ref)).toMatchObject({ id: page.id });
  await expect(decryptPageMetadata(old, ref)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const history = requireValue(await store.revisions.get(head.item.revisionId));
  expect(history).toMatchObject({
    version: 1,
    item: {
      revisionId: head.item.revisionId,
      updatedAt: head.item.updatedAt,
      deleted: true,
      keyVersion: migration.version,
    },
  });
  expect(await decryptItem(current, history.item)).toStrictEqual(page);
  await expect(decryptItem(old, history.item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const historicRef = { ...history.item, navigation: requireValue(history.item.navigation) };
  expect(await decryptPageMetadata(current, historicRef)).toMatchObject({ id: page.id });
  await expect(decryptPageMetadata(old, historicRef)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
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
  migration.history.pull = async (cursor) => ({
    events: [event].filter((row) => row.cursor > cursor),
    cursor: event.cursor,
    more: false,
  });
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

it("keeps terminal deletions terminal and preserves a displaced draft across migration", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, old, page, head, marker } = await setup(store);
  const { vaultId, runtime } = migration;
  const nav = await encryptPageMetadata(old, head.item, { id: page.id }, true);
  const terminal = await encryptItem(old, vaultId, 1, page.id, page, true, {
    ...nav,
    purged: true,
  });
  const draftKey = `purged-draft:${vaultId}:${page.id}`;
  await store.save(head.item);
  await store.apply({ item: terminal, version: 2, cursor: 2, mutationId: terminal.revisionId });
  const navKey = `navigation:${vaultId}:${page.id}`;
  await store.meta.put({
    key: navKey,
    value: {
      version: 2,
      cursor: 2,
      page: {
        id: page.id,
        vaultId,
        deleted: true,
        keyVersion: 1,
        navigation: terminal.navigation,
      },
    },
  });
  const draft = await store.meta.get(draftKey);
  expect(draft).toBeDefined();
  await resumePqNotes(migration, async () => {});
  expect(await store.meta.get(marker)).toBeDefined();
  expect(await store.meta.get(draftKey)).toStrictEqual(draft);
  const { item } = requireValue(await store.items.get(page.id));
  expect((await store.meta.get(navKey))?.value).toMatchObject({
    page: {
      keyVersion: migration.version,
      navigation: { purged: true },
    },
  });
  expect(item.navigation?.purged).toBe(true);
  expect(item.revisionId).toBe(terminal.revisionId);
  expect((await store.revisions.get(terminal.revisionId))?.item).toStrictEqual(item);
  expect(await store.queue.count()).toBe(0);
  expect(await decryptItem(requireValue(runtime.keys.get(vaultId)), item)).toStrictEqual(page);
  await expect(decryptItem(old, item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});

it("upgrades a legacy revision without navigation and rejects a generation rollback", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, old, page } = await setup(store);
  const { vaultId, version, runtime } = migration;
  const current = requireValue(runtime.keys.get(vaultId));
  const legacy = await encryptItem(old, vaultId, 1, page.id, page);
  const upgraded = await reencryptRevision(old, current, version, legacy);
  expect(upgraded.navigation).toBeUndefined();
  expect(await decryptItem(current, upgraded)).toStrictEqual(page);
  await expect(reencryptRevision(current, old, 1, upgraded)).rejects.toThrow("移行先の鍵世代");
});

it("upgrades displaced local history without publishing superseded offline edits", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  const { migration, page, head, marker } = await setup(store);
  const { vaultId, runtime, version } = migration;
  await store.save(head.item);
  const draft = requireValue(await store.revisions.get(head.item.revisionId));
  const key = requireValue(runtime.keys.get(vaultId));
  const latest = await encryptPage(
    key,
    { id: page.id, vaultId, keyVersion: version, deleted: false },
    page,
  );
  await store.save(latest, head.item.revisionId);
  const events: SyncEvent[] = [];
  migration.history.pull = async () => ({ events, cursor: events.length, more: false });
  await resumePqNotes(
    migration,
    createToggleableSync(store, vaultId, events, () => false),
  );
  expect(events.map((event) => event.item.revisionId)).toStrictEqual([latest.revisionId]);
  const history = requireValue(await store.revisions.get(draft.id));
  expect(history).toStrictEqual({ ...draft, item: history.item });
  expect(await decryptItem(key, history.item)).toStrictEqual(page);
  expect(await store.meta.get(marker)).toBeUndefined();
});

it("reconciles a lost R2 replacement response and refreshes the local attachment cache", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { migration, old, marker } = await setup(store);
  const { vaultId, version, runtime, assertCurrent } = migration;
  const bytes = new Uint8Array([1, 2, 3]);
  const asset = await encryptAttachment(old, vaultId, 1, bytes);
  await store.cacheAttachment(asset);
  let remote = asset;
  vi.spyOn(api.v1.files, "migrationPage")
    .mockResolvedValueOnce([asset.id])
    .mockResolvedValueOnce([asset.id])
    .mockResolvedValue([]);
  vi.spyOn(api.v1.files, "get").mockImplementation(async () => remote);
  vi.spyOn(api.v1.files, "replace").mockImplementation(async (next) => {
    remote = next;
    throw new TypeError("lost response");
  });
  const resume = () =>
    resumePqNotes(
      {
        ...migration,
        migrateFiles: () =>
          migratePersonalFiles(store, runtime.keys, { vaultId, version, assertCurrent }),
      },
      async () => {},
    );
  await expect(resume()).rejects.toThrow("lost response");
  expect(await store.meta.get(marker)).toBeDefined();
  store.close();
  await store.open();
  await resume();
  expect(await store.meta.get(marker)).toBeUndefined();
  expect((await store.attachments.get(asset.id))?.asset).toStrictEqual(remote);
  expect(await decryptAttachment(runtime.keys, remote)).toStrictEqual(bytes);
  await expect(
    decryptAttachment(new Map([[`${vaultId}:${version}`, old]]), remote),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
});

it("migrates a late cache entry without republishing it and retains the marker for quarantine", async () => {
  const store = new LocalStore(crypto.randomUUID());
  onTestFinished(() => store.delete());
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { migration, old, marker } = await setup(store);
  const { vaultId, version, runtime, assertCurrent } = migration;
  const bytes = new Uint8Array([4, 5]);
  const asset = await encryptAttachment(old, vaultId, 1, bytes);
  const held = await encryptAttachment(old, vaultId, 1, bytes);
  vi.spyOn(api.v1.files, "migrationPage").mockResolvedValue([]);
  const migrateFiles = () =>
    migratePersonalFiles(store, runtime.keys, { vaultId, version, assertCurrent });
  await resumePqNotes(
    {
      ...migration,
      migrateFiles: async () => {
        await migrateFiles();
        await store.cacheAttachment(asset);
      },
    },
    async () => {},
  );
  expect(await store.meta.get(marker)).toBeDefined();
  await store.cacheAttachment(held);
  await store.quarantineAttachment(held.id, held, "unauthenticated");
  await resumePqNotes({ ...migration, migrateFiles }, async () => {});
  const cached = requireValue(await store.attachments.get(asset.id));
  expect(cached.uploaded).toBe(1);
  expect(cached.asset.keyVersion).toBe(version);
  expect(await decryptAttachment(runtime.keys, cached.asset)).toStrictEqual(bytes);
  await expect(
    decryptAttachment(new Map([[`${vaultId}:${version}`, old]]), cached.asset),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
  expect(await store.meta.get(marker)).toBeDefined();
  expect(await store.quarantinedAttachments()).toMatchObject([{ asset: held }]);
  await store.cacheAttachment(
    await encryptAttachment(
      requireValue(runtime.keys.get(vaultId)),
      vaultId,
      version,
      bytes,
      held.id,
    ),
  );
  const foreign = await encryptAttachment(old, crypto.randomUUID(), 1, bytes);
  await store.cacheAttachment(foreign);
  await store.quarantineAttachment(foreign.id, foreign, "foreign-vault");
  await resumePqNotes({ ...migration, migrateFiles }, async () => {});
  expect(await store.meta.get(marker)).toBeUndefined();
  await expect(store.cacheAttachment(asset)).rejects.toThrow("添付の鍵が更新");
  expect(await store.attachments.get(asset.id)).toStrictEqual(cached);
});
