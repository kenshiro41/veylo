import { Dexie } from "dexie";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { type Attachment, keyBundleSchema } from "@veylo/shared";
import { encryptedItem, syncEvent } from "../../../tests/fixtures/encrypted";
import legacy from "../../../tests/fixtures/legacy-backup.json";
import { closeOwnedTestStore } from "../../../tests/fixtures/storage";
import {
  ACCOUNT_REGISTRY_KEY,
  LEGACY_DB_NAME,
  LocalStore,
  accountDbName,
  clearAccountRegistry,
  createAccountStore,
  deleteAccountStore,
  deleteAllAccountStores,
  migrateLegacyStore,
  readAccountRegistry,
  registerAccount,
  removeAccountRecord,
  setActiveAccount,
  setPendingLogout,
} from "./index";

function makeAttachment(vaultId: string): Attachment {
  return {
    id: crypto.randomUUID(),
    vaultId,
    keyVersion: 1,
    wrappedKey: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
    content: { v: 1, iv: "AAAAAAAAAAAAAAAA", data: "AAAA" },
  };
}

beforeEach(async () => {
  await deleteAllAccountStores();
});

afterEach(async () => {
  await deleteAllAccountStores();
});

it("validates account DB names and rejects foreign bundles inside an account store", async () => {
  const accountA = crypto.randomUUID();
  const accountB = crypto.randomUUID();
  expect(accountDbName(accountA)).toBe(`veylo-account-${accountA}`);
  expect(() => accountDbName("not-a-uuid")).toThrow(expect.objectContaining({ name: "ValiError" }));

  const store = createAccountStore(accountA);
  try {
    const baseBundle = v.parse(keyBundleSchema, legacy.bundle);
    await store.meta.put({ key: "bundle", value: { ...baseBundle, id: accountB } });
    await expect(store.bundle()).rejects.toThrow("一致しません");
    await store.meta.put({ key: "bundle", value: { ...baseBundle, id: accountA } });
    expect((await store.bundle())?.id).toBe(accountA);
  } finally {
    try {
      await closeOwnedTestStore(store);
    } finally {
      await deleteAccountStore(accountA);
    }
  }
  expect(await Dexie.exists(accountDbName(accountA))).toBe(false);
});

it("manages the common account registry safely and recovers from corrupt storage", () => {
  const accountA = crypto.randomUUID();
  const accountB = crypto.randomUUID();
  localStorage.setItem(ACCOUNT_REGISTRY_KEY, "{invalid-json");
  expect(readAccountRegistry()).toStrictEqual({
    v: 1,
    activeAccountId: null,
    pendingLogoutAccountId: null,
    accounts: [],
  });

  registerAccount(accountA, "local");
  registerAccount(accountA, "cloud", false);
  registerAccount(accountB, "local", true);
  let registry = readAccountRegistry();
  expect(registry.activeAccountId).toBe(accountB);
  expect(registry.accounts.find((entry) => entry.id === accountA)?.kind).toBe("cloud");

  setActiveAccount(accountA);
  expect(readAccountRegistry().activeAccountId).toBe(accountA);
  expect(() => setActiveAccount(crypto.randomUUID())).toThrow("登録されていない");

  setPendingLogout(accountA);
  expect(readAccountRegistry().pendingLogoutAccountId).toBe(accountA);

  removeAccountRecord(accountA);
  registry = readAccountRegistry();
  expect(registry.activeAccountId).toBeNull();
  expect(registry.pendingLogoutAccountId).toBeNull();
  expect(registry.accounts.map((entry) => entry.id)).toStrictEqual([accountB]);

  clearAccountRegistry();
  expect(readAccountRegistry().accounts).toStrictEqual([]);
});

it("returns null when legacy DB is absent or empty and deletes empty legacy DB", async () => {
  expect(await migrateLegacyStore()).toBeNull();

  const empty = new LocalStore(LEGACY_DB_NAME);
  await empty.open();
  empty.close();
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(true);
  expect(await migrateLegacyStore()).toBeNull();
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(false);
});

it("migrates a legacy cloud store atomically with all 6 tables and deletes veylo-v1", async () => {
  const baseBundle = v.parse(keyBundleSchema, legacy.bundle);
  const accountId = baseBundle.id;
  const vaultId = baseBundle.vaults[0].id;
  const item = encryptedItem({ vaultId });
  const conflictRemote = { ...item, revisionId: crypto.randomUUID() };
  const asset = makeAttachment(vaultId);

  const legacyDb = new LocalStore(LEGACY_DB_NAME);
  try {
    await legacyDb.meta.bulkPut([
      { key: "bundle", value: baseBundle },
      { key: "userId", value: accountId },
      { key: "keyVersion", value: 3 },
      { key: "cursor", value: 42 },
    ]);
    await legacyDb.save(item);
    await legacyDb.conflicts.put({ id: item.id, local: item, remote: conflictRemote, version: 2 });
    await legacyDb.attachments.put({ id: asset.id, asset, uploaded: 0 });
  } finally {
    legacyDb.close();
  }

  expect(await migrateLegacyStore()).toBe(accountId);
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(false);
  const registry = readAccountRegistry();
  expect(registry.activeAccountId).toBe(accountId);
  expect(registry.accounts).toHaveLength(1);
  expect(registry.accounts[0]?.kind).toBe("cloud");

  const migrated = createAccountStore(accountId);
  try {
    expect((await migrated.bundle())?.id).toBe(accountId);
    expect((await migrated.meta.get("cursor"))?.value).toBe(42);
    expect((await migrated.meta.get("migratedFromLegacy"))?.value).toBe(true);
    expect(await migrated.items.count()).toBe(1);
    expect(await migrated.queue.count()).toBe(1);
    expect(await migrated.revisions.count()).toBe(1);
    expect(await migrated.conflicts.count()).toBe(1);
    expect(await migrated.attachments.count()).toBe(1);
  } finally {
    migrated.close();
  }
});

it("migrates a legacy local-only store and pendingKeys-only store cleanly", async () => {
  const baseBundle = v.parse(keyBundleSchema, legacy.bundle);
  const localLegacy = new LocalStore(LEGACY_DB_NAME);
  try {
    await localLegacy.meta.put({ key: "bundle", value: baseBundle });
  } finally {
    localLegacy.close();
  }
  expect(await migrateLegacyStore()).toBe(baseBundle.id);
  expect(readAccountRegistry().accounts[0]?.kind).toBe("local");

  await deleteAllAccountStores();

  const pendingBundle = { ...baseBundle, id: crypto.randomUUID() };
  const pendingLegacy = new LocalStore(LEGACY_DB_NAME);
  try {
    await pendingLegacy.meta.put({
      key: "pendingKeys",
      value: { bundle: pendingBundle, version: 1 },
    });
  } finally {
    pendingLegacy.close();
  }
  expect(await migrateLegacyStore()).toBe(pendingBundle.id);
  expect(readAccountRegistry().accounts[0]?.kind).toBe("cloud");
});

it("is idempotent on crash recovery and refuses to overwrite conflicting target data or corrupt legacy DB", async () => {
  const baseBundle = v.parse(keyBundleSchema, legacy.bundle);
  const accountId = baseBundle.id;

  const target = createAccountStore(accountId);
  try {
    await target.meta.put({ key: "migratedFromLegacy", value: true });
    await target.meta.put({ key: "bundle", value: baseBundle });
  } finally {
    target.close();
  }
  const leftover = new LocalStore(LEGACY_DB_NAME);
  try {
    await leftover.meta.put({ key: "bundle", value: baseBundle });
  } finally {
    leftover.close();
  }
  setPendingLogout(accountId);
  expect(await migrateLegacyStore()).toBe(accountId);
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(false);
  expect(readAccountRegistry().activeAccountId).toBeNull();

  await deleteAllAccountStores();

  const conflictingTarget = createAccountStore(accountId);
  try {
    await conflictingTarget.items.put({
      id: crypto.randomUUID(),
      item: encryptedItem(),
      version: 1,
      localOrder: 0,
    });
  } finally {
    conflictingTarget.close();
  }
  const legacyConflict = new LocalStore(LEGACY_DB_NAME);
  try {
    await legacyConflict.meta.put({ key: "bundle", value: baseBundle });
  } finally {
    legacyConflict.close();
  }
  await expect(migrateLegacyStore()).rejects.toThrow("既存データ");
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(true);

  await deleteAllAccountStores();

  const corruptLegacy = new LocalStore(LEGACY_DB_NAME);
  try {
    await corruptLegacy.meta.put({ key: "bundle", value: baseBundle });
    await corruptLegacy.meta.put({ key: "userId", value: crypto.randomUUID() });
  } finally {
    corruptLegacy.close();
  }
  await expect(migrateLegacyStore()).rejects.toThrow("一致しません");
  expect(await Dexie.exists(LEGACY_DB_NAME)).toBe(true);
});

it("deletes all account stores and clears registry via deleteAllAccountStores", async () => {
  const idA = crypto.randomUUID();
  const idB = crypto.randomUUID();
  const sA = createAccountStore(idA);
  const sB = createAccountStore(idB);
  await sA.apply(syncEvent(encryptedItem()));
  await sB.apply(syncEvent(encryptedItem()));
  sA.close();
  sB.close();
  registerAccount(idA, "cloud");

  await deleteAllAccountStores();
  expect(await Dexie.exists(accountDbName(idA))).toBe(false);
  expect(await Dexie.exists(accountDbName(idB))).toBe(false);
  expect(readAccountRegistry().accounts).toStrictEqual([]);
});
