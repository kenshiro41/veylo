import * as v from "valibot";
import { type VaultRuntime } from "@/application/vault-state.client";
import { type api } from "@veylo/api-client";
import {
  decryptItem,
  decryptPageMetadata,
  encryptPageMetadata,
  itemKey,
  reencryptRevision,
} from "@veylo/crypto";
import {
  requireValue,
  isRecord,
  navigationEventSchema,
  type EncryptedItem,
  type SyncEvent,
} from "@veylo/shared";
import { attachmentFloorKey, type LocalStore } from "@veylo/storage";
import { assertCursor } from "@veylo/sync";
import { encryptPage, navigationPrefix } from "./vault-stream.client";

export const pqNotesKey = (vaultId: string) => `pqNotes:${vaultId}`;

type Migration = {
  migrateFiles: () => Promise<void>;
  history: Pick<typeof api.v1.sync, "pull" | "replaceRevision">;
  store: LocalStore;
  vaultId: string;
  version: number;
  runtime: Pick<VaultRuntime, "writes" | "dirtyPages" | "keys">;
  validate: (item: EncryptedItem) => Promise<unknown>;
  assertCurrent: () => void;
};

async function hasWarnings(store: LocalStore, vaultId: string) {
  return store.meta
    .where("key")
    .startsWithAnyOf(
      `purged-draft:${vaultId}:`,
      `body-receipt:${vaultId}:`,
      `quarantine:${vaultId}:`,
      `unverified:${vaultId}:`,
      `unverified-navigation:${vaultId}:`,
    )
    .count();
}

async function assertGeneration({ store, vaultId, version, assertCurrent }: Migration) {
  const vault = (await store.bundle())?.vaults.find((entry) => entry.id === vaultId);
  if (
    vault?.kind !== "notes" ||
    vault.keyVersion !== version ||
    (await store.meta.get("pendingKeys"))
  ) {
    throw new Error("鍵が変更されました。同期してからもう一度お試しください");
  }
  assertCurrent();
}

// Only rewrite confirmed heads. A concurrent edit retains its own revision and outbox entry.
async function stageNotes(migration: Migration) {
  const { store, vaultId, version, runtime, assertCurrent } = migration;
  const { keys, dirtyPages: dirty } = runtime;
  let staged = false;
  for (const row of await store.itemsByVault(vaultId)) {
    if (
      row.item.navigation?.purged ||
      row.item.keyVersion >= version ||
      row.version === 0 ||
      dirty.has(row.id)
    ) {
      continue;
    }
    assertCurrent();
    await migration.validate(row.item);
    const value = await decryptItem(itemKey(keys, row.item), row.item);

    const item = await encryptPage(
      requireValue(keys.get(vaultId)),
      { id: row.id, vaultId, keyVersion: version, deleted: row.item.deleted },
      value,
    );
    await store.transaction(
      "rw",
      [store.meta, store.items, store.queue, store.revisions, store.conflicts],
      async () => {
        const current = await store.items.get(row.id);
        if (
          current?.item.revisionId !== row.item.revisionId ||
          current.version !== row.version ||
          (await store.revisions.get(row.item.revisionId))?.version !== row.version ||
          (await store.queue.where("item.id").equals(row.id).count()) ||
          (await store.conflicts.get(row.id)) ||
          (await hasWarnings(store, vaultId))
        ) {
          return;
        }
        await assertGeneration(migration);
        if (dirty.has(row.id)) return;
        await store.save(item, row.item.revisionId);
        staged = true;
      },
    );
  }
  return staged;
}

// Keep the original revision identity and history order. A draft can still be in flight.
async function migrateHistory(migration: Migration) {
  const { store, vaultId, version, runtime, assertCurrent } = migration;
  const { keys } = runtime;
  let after = "";
  for (;;) {
    const rows = await store.revisions.where("id").above(after).limit(16).toArray();
    if (!rows.length) return;
    for (const row of rows) {
      after = row.id;
      if (row.item.vaultId !== vaultId || row.item.keyVersion >= version) continue;
      assertCurrent();
      const item = await reencryptRevision(
        itemKey(keys, row.item),
        requireValue(keys.get(vaultId)),
        version,
        row.item,
      );
      await store.transaction(
        "rw",
        [store.meta, store.items, store.revisions, store.queue, store.conflicts],
        async () => {
          const current = await store.revisions.get(row.id);
          if (
            !current ||
            (await store.queue.get(row.id)) ||
            (await store.conflicts.get(row.itemId)) ||
            current.version !== row.version ||
            JSON.stringify(current.item) !== JSON.stringify(row.item)
          ) {
            return;
          }
          const head = await store.items.get(row.itemId);
          if (head?.item.revisionId === row.id) {
            // A terminal deletion cannot be pushed as another revision.
            if (
              !item.navigation?.purged ||
              head.version !== row.version ||
              JSON.stringify(head.item) !== JSON.stringify(row.item)
            ) {
              return;
            }
            await store.items.update(row.itemId, { item });
          }
          await assertGeneration(migration);
          await store.revisions.update(row.id, { item });
        },
      );
    }
  }
}

async function migrateNavigation(migration: Migration) {
  const { store, vaultId, version, runtime, assertCurrent } = migration;
  const navigation = await store.meta.where("key").startsWith(navigationPrefix(vaultId)).toArray();
  for (const row of navigation) {
    const event = v.parse(navigationEventSchema, row.value);
    const { page } = event;
    if (page.vaultId !== vaultId || page.keyVersion >= version) continue;
    assertCurrent();
    const metadata = await decryptPageMetadata(itemKey(runtime.keys, page), page);
    const ref = { ...page, keyVersion: version };
    ref.navigation = {
      ...(await encryptPageMetadata(
        requireValue(runtime.keys.get(vaultId)),
        ref,
        metadata,
        page.navigation.purged,
      )),
      ...(page.navigation.purged ? { purged: true as const } : {}),
    };
    await store.transaction("rw", store.meta, async () => {
      const current = await store.meta.get(row.key);
      if (JSON.stringify(current?.value) !== JSON.stringify(row.value)) return;
      await assertGeneration(migration);
      await store.meta.put({ key: row.key, value: { ...event, page: ref } });
    });
  }
}

async function migrateRemoteEvent(migration: Migration, event: SyncEvent) {
  const { history, runtime, vaultId, version } = migration;
  const { item } = event;
  if (item.vaultId !== vaultId) return;
  if (item.keyVersion > version) throw new Error("鍵の更新が必要です");
  if (item.keyVersion === version) {
    const key = requireValue(runtime.keys.get(vaultId));
    await decryptItem(key, item);
    if (item.navigation) {
      await decryptPageMetadata(key, { ...item, navigation: item.navigation });
    }
    return;
  }
  const replacement = await reencryptRevision(
    itemKey(runtime.keys, item),
    requireValue(runtime.keys.get(vaultId)),
    version,
    item,
  );
  await assertGeneration(migration);
  await history.replaceRevision(
    { ...event, item: replacement },
    { keyVersion: item.keyVersion, iv: item.content.iv },
  );
}

// The migration cursor advances only after authentication or a successful replacement.
// A lost response is reconciled by observing the updated generation on the next pass.
async function migrateRemoteHistory(migration: Migration) {
  const { history, assertCurrent } = migration;
  const key = `pqHistory:${migration.vaultId}:${migration.version}`;
  let cursor = v.parse(
    v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    (await migration.store.meta.get(key))?.value ?? 0,
  );
  for (;;) {
    assertCurrent();
    const page = await history.pull(cursor);
    assertCursor(page, cursor);
    for (const event of page.events) {
      if (event.cursor <= cursor) throw new Error("同期カーソルの巻き戻しを検出しました");
      cursor = event.cursor;
      assertCurrent();
      await migrateRemoteEvent(migration, event);
      assertCurrent();
      await migration.store.meta.put({ key, value: cursor });
    }
    if (!page.more) return cursor;
  }
}

async function confirmedHeads(store: LocalStore, vaultId: string, version: number) {
  const rows = await store.itemsByVault(vaultId);
  if (rows.some((row) => row.version < 1 || row.item.keyVersion !== version)) {
    return false;
  }
  const confirmed = await store.revisions.bulkGet(rows.map((row) => row.item.revisionId));
  if (
    rows.some((row, i) => confirmed[i]?.version !== row.version || confirmed[i]?.itemId !== row.id)
  ) {
    return false;
  }
  const heads = new Map(rows.map((row) => [row.id, row.version]));
  const navigation = await store.meta.where("key").startsWith(navigationPrefix(vaultId)).toArray();
  return navigation.every((row) => {
    const event = v.parse(navigationEventSchema, row.value);
    return (
      event.page.vaultId === vaultId &&
      event.page.keyVersion === version &&
      (heads.get(event.page.id) ?? 0) >= event.version
    );
  });
}

export async function resumePqNotes(migration: Migration, synchronize: () => Promise<void>) {
  const { store, vaultId, version, assertCurrent } = migration;
  const marker = pqNotesKey(vaultId);
  const minimum = (await store.meta.get(marker))?.value;
  if (minimum === undefined) return false;
  if (
    typeof minimum !== "number" ||
    !Number.isSafeInteger(minimum) ||
    minimum < 1 ||
    minimum > version
  ) {
    throw new Error("移行後の鍵で保管庫を開いてください");
  }
  assertCurrent();
  await assertGeneration(migration);
  // Selective navigation sync alone may omit bodies that have never been opened here.
  await synchronize();
  assertCurrent();
  const { runtime } = migration;
  const work = runtime.writes.catch(() => {}).then(() => stageNotes(migration));
  runtime.writes = work.then(
    () => {
      return;
    },
    () => {},
  );
  if (await work) {
    assertCurrent();
    await synchronize();
  }
  await migrateHistory(migration);
  await migrateNavigation(migration);
  if (!(await confirmedHeads(store, vaultId, version))) return true;
  const remoteCursor = await migrateRemoteHistory(migration);
  await assertGeneration(migration);
  await migration.migrateFiles();
  await store.transaction(
    "rw",
    [store.meta, store.items, store.queue, store.conflicts, store.attachments, store.revisions],
    async () => {
      if (
        (await store.meta.get(marker))?.value !== minimum ||
        Number((await store.meta.get(`sync-head:${vaultId}`))?.value ?? 0) > remoteCursor ||
        (await store.conflictCountByVault(vaultId)) ||
        (await store.hasPendingForVaults([vaultId])) ||
        (await hasWarnings(store, vaultId)) ||
        (await store.quarantinedAttachments()).some(
          ({ asset }) =>
            !isRecord(asset) || typeof asset.vaultId !== "string" || asset.vaultId === vaultId,
        ) ||
        (await store.attachments
          .where("[asset.vaultId+uploaded]")
          .equals([vaultId, 1])
          .filter(({ asset }) => asset.keyVersion !== version)
          .first()) ||
        (await store.revisions
          .filter(({ item }) => item.vaultId === vaultId && item.keyVersion !== version)
          .first()) ||
        !(await confirmedHeads(store, vaultId, version))
      ) {
        return;
      }
      await assertGeneration(migration);
      if (!runtime.dirtyPages.size) {
        await store.meta.put({ key: attachmentFloorKey(vaultId), value: version });
        await store.meta.bulkDelete([
          marker,
          `pqHistory:${vaultId}:${version}`,
          `pqFiles:${vaultId}:${version}`,
        ]);
      }
    },
  );
  return true;
}
