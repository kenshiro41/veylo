import * as v from "valibot";
import { type VaultRuntime } from "@/application/vault-state.client";
import { decryptItem, itemKey } from "@veylo/crypto";
import { requireValue, navigationEventSchema, type EncryptedItem } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";
import { encryptPage, navigationPrefix } from "./vault-stream.client";

export const pqNotesKey = (vaultId: string) => `pqNotes:${vaultId}`;

type Migration = {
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

async function confirmedHeads(store: LocalStore, vaultId: string, version: number) {
  const rows = await store.itemsByVault(vaultId);
  if (
    rows.some(
      (row) => row.version < 1 || (!row.item.navigation?.purged && row.item.keyVersion !== version),
    )
  ) {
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
    return event.page.vaultId === vaultId && (heads.get(event.page.id) ?? 0) >= event.version;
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
  await store.transaction(
    "rw",
    [store.meta, store.items, store.queue, store.conflicts, store.attachments, store.revisions],
    async () => {
      if (
        (await store.meta.get(marker))?.value !== minimum ||
        (await store.conflictCountByVault(vaultId)) ||
        (await store.hasPendingForVaults([vaultId])) ||
        (await hasWarnings(store, vaultId)) ||
        !(await confirmedHeads(store, vaultId, version))
      ) {
        return;
      }
      await assertGeneration(migration);
      if (!runtime.dirtyPages.size) await store.meta.delete(marker);
    },
  );
  return true;
}
