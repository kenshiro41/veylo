import { parse } from "valibot";
import { expect, it } from "vite-plus/test";
import { keyBundleSchema, encryptedItemSchema } from "@veylo/shared";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, initial, legacyRecoveryKey } from "./crypto.fixture";
import {
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  enableDeviceKeyAccess,
  rotateVaultWithNewAccessKey,
  createBackup,
  verifyBackup,
  encryptAttachment,
  decryptAttachment,
  encode,
  seal,
  open,
} from "./index";
registerFixtureHooks();
it("unlocks legacy KDF bundles via recovery key and migrates them without changing item keys", async () => {
  const bundle = parse(keyBundleSchema, legacyBackup.bundle);
  const keys = await unlock(bundle, legacyRecoveryKey);
  const changed = await enableDeviceKeyAccess(bundle, legacyRecoveryKey, keys);
  changed.vakBytes.fill(0);
  expect(changed.bundle.kdf).toBeNull();
  const reopened = await unlock(changed.bundle, legacyRecoveryKey);
  for (const rawItem of legacyBackup.items) {
    const item = parse(encryptedItemSchema, rawItem);
    expect(await decryptItem(itemKey(reopened, item), item)).toStrictEqual(
      await decryptItem(itemKey(keys, item), item),
    );
  }
});
it("rejects unsupported envelope versions, invalid IVs, and mismatched AAD", async () => {
  const key = requireValue(initial.keys.get(initial.bundle.vaults[0].id));
  const envelope = await seal(key, new Uint8Array(), "purpose A");
  expect(await open(key, envelope, "purpose A")).toStrictEqual(new Uint8Array());
  await expect(open(key, { ...envelope, v: 2 }, "purpose A")).rejects.toThrow("暗号形式");
  await expect(
    open(key, { ...envelope, iv: encode(new Uint8Array(11)) }, "purpose A"),
  ).rejects.toThrow("暗号形式");
  await expect(open(key, envelope, "purpose B")).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});
it("selects a versioned key before the legacy key and refuses unknown key versions", async () => {
  const v = initial.bundle.vaults[0];
  const legacy = requireValue(initial.keys.get(v.id));
  const versioned = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const keys = new Map([
    [v.id, legacy],
    [`${v.id}:1`, versioned],
  ]);
  expect(itemKey(keys, { vaultId: v.id, keyVersion: 1 })).toBe(versioned);
  expect(itemKey(initial.keys, { vaultId: v.id, keyVersion: 1 })).toBe(legacy);
  expect(() => itemKey(keys, { vaultId: v.id, keyVersion: 2 })).toThrow("鍵の更新");
  expect(() => itemKey(keys, { vaultId: crypto.randomUUID(), keyVersion: 1 })).toThrow("鍵の更新");
});
it("authenticates vault/revision identity, wrapped item keys, and attachment identity", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const item = await encryptItem(
    key,
    v.id,
    1,
    crypto.randomUUID(),
    { empty: "", list: [], value: null },
    true,
  );
  expect(await decryptItem(key, item)).toStrictEqual({ empty: "", list: [], value: null });
  const other = await encryptItem(key, v.id, 1, crypto.randomUUID(), "other");
  for (const changed of [
    { ...item, vaultId: crypto.randomUUID() },
    { ...item, revisionId: crypto.randomUUID() },
    { ...item, wrappedKey: other.wrappedKey },
    { ...item, content: other.content },
  ]) {
    await expect(decryptItem(key, changed)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
  }
  const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([0, 255]));
  for (const changed of [
    { ...asset, keyVersion: 2 },
    { ...asset, vaultId: crypto.randomUUID() },
  ]) {
    await expect(decryptAttachment(initial.keys, changed)).rejects.toThrow("鍵の更新が必要です");
  }
  for (const changed of [
    { ...asset, id: crypto.randomUUID() },
    { ...asset, content: { ...asset.content, data: "AAAA" } },
  ]) {
    await expect(decryptAttachment(initial.keys, changed)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
  }
});
it("round-trips empty and exactly 5MiB attachments and rejects one byte above the limit", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  for (const bytes of [new Uint8Array(), new Uint8Array(5 * 1024 * 1024).fill(254)]) {
    const asset = await encryptAttachment(key, v.id, 1, bytes);
    expect(await decryptAttachment(initial.keys, asset)).toStrictEqual(bytes);
  }
  await expect(
    encryptAttachment(key, v.id, 1, new Uint8Array(5 * 1024 * 1024 + 1)),
  ).rejects.toThrow("5MB");
});
it("rejects rotations for missing vaults or an incorrect recovery key", async () => {
  const v = initial.bundle.vaults[0];
  await expect(
    rotateVaultWithNewAccessKey(initial.bundle, crypto.randomUUID(), initial.recoveryKey),
  ).rejects.toThrow("見つかりません");
  await expect(
    rotateVaultWithNewAccessKey(initial.bundle, v.id, encode(new Uint8Array(32))),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));
});
it("rejects a forged digest of the wrong length and corrupted authenticated backup contents", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const backup = await createBackup(initial.bundle, initial.keys, [], []);
  const manifest = await seal(key, new Uint8Array(31), `veylo:backup:1:${initial.bundle.id}`);
  await expect(verifyBackup({ ...backup, manifest }, initial.recoveryKey)).rejects.toThrow(
    "改ざん",
  );
  const invalidItem = await encryptItem(key, v.id, 1, crypto.randomUUID(), "damaged");
  invalidItem.content.data = "AAAA";
  const invalidAsset = await encryptAttachment(key, v.id, 1, new Uint8Array([1]));
  invalidAsset.content.data = "AAAA";
  for (const [items, attachments] of [
    [[invalidItem], []],
    [[], [invalidAsset]],
  ] as const) {
    const authenticated = await createBackup(
      initial.bundle,
      initial.keys,
      [...items],
      [...attachments],
    );
    await expect(verifyBackup(authenticated, initial.recoveryKey)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
  }
});
it("creates only a notes vault with independent item keys and random IVs", async () => {
  expect(initial.bundle.vaults.map((v) => v.kind)).toStrictEqual(["notes"]);
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const id = crypto.randomUUID();
  const a = await encryptItem(key, v.id, 1, id, { title: "secret" });
  const b = await encryptItem(key, v.id, 1, id, { title: "secret" });
  expect(await decryptItem(key, a)).toStrictEqual({ title: "secret" });
  expect(a.content).not.toStrictEqual(b.content);
  const foreignKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  await expect(decryptItem(foreignKey, a)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});
