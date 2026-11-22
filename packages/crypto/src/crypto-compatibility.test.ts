import { registerFixtureHooks, initial, password } from "./crypto.fixture";
import { requireValue } from "../../../tests/fixtures/required";
import { expect, it } from "vite-plus/test";
import {
  unlock,
  encryptItem,
  decryptItem,
  itemKey,
  changePassword,
  rotateVault,
  createBackup,
  verifyBackup,
  encryptAttachment,
  decryptAttachment,
  derive,
  encode,
  seal,
  open,
} from "./index";
registerFixtureHooks();
it("still unlocks weak legacy passwords and upgrades them without changing item keys", async () => {
  const vault = initial.bundle.vaults[0];
  const aad = JSON.stringify(["veylo", 1, "vmk", initial.bundle.id, vault.id, 1, "master"]);
  const raw = await open(await derive(password, initial.bundle.kdf), vault.master, aad);
  const legacy = {
    ...initial.bundle,
    vaults: [
      { ...vault, master: await seal(await derive("aaaaaaaaaaaa", initial.bundle.kdf), raw, aad) },
    ],
  };
  raw.fill(0);
  const item = await encryptItem(
    requireValue(initial.keys.get(vault.id)),
    vault.id,
    1,
    crypto.randomUUID(),
    "legacy",
  );
  const backup = await createBackup(legacy, initial.keys, [item], []);
  await expect(verifyBackup(backup, "aaaaaaaaaaaa")).resolves.toHaveProperty("keys");
  const changed = await changePassword(legacy, "aaaaaaaaaaaa", password);
  expect(await decryptItem(itemKey(await unlock(changed, password), item), item)).toBe("legacy");
  await expect(unlock(changed, "aaaaaaaaaaaa")).rejects.toThrow();
});
it("rejects unsupported envelope versions, invalid IVs, and mismatched AAD", async () => {
  const key = requireValue(initial.keys.get(initial.bundle.vaults[0].id));
  const envelope = await seal(key, new Uint8Array(), "purpose A");
  expect(await open(key, envelope, "purpose A")).toEqual(new Uint8Array());
  await expect(open(key, { ...envelope, v: 2 }, "purpose A")).rejects.toThrow("暗号形式");
  await expect(
    open(key, { ...envelope, iv: encode(new Uint8Array(11)) }, "purpose A"),
  ).rejects.toThrow("暗号形式");
  await expect(open(key, envelope, "purpose B")).rejects.toThrow();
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
  expect(await decryptItem(key, item)).toEqual({ empty: "", list: [], value: null });
  const other = await encryptItem(key, v.id, 1, crypto.randomUUID(), "other");
  for (const changed of [
    { ...item, vaultId: crypto.randomUUID() },
    { ...item, revisionId: crypto.randomUUID() },
    { ...item, wrappedKey: other.wrappedKey },
    { ...item, content: other.content },
  ])
    await expect(decryptItem(key, changed)).rejects.toThrow();
  const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([0, 255]));
  for (const changed of [
    { ...asset, id: crypto.randomUUID() },
    { ...asset, keyVersion: 2 },
    { ...asset, vaultId: crypto.randomUUID() },
    { ...asset, content: { ...asset.content, data: "AAAA" } },
  ])
    await expect(decryptAttachment(initial.keys, changed)).rejects.toThrow();
});
it("round-trips empty and exactly 5MiB attachments and rejects one byte above the limit", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  for (const bytes of [new Uint8Array(), new Uint8Array(5 * 1024 * 1024).fill(254)]) {
    const asset = await encryptAttachment(key, v.id, 1, bytes);
    expect(await decryptAttachment(initial.keys, asset)).toEqual(bytes);
  }
  await expect(
    encryptAttachment(key, v.id, 1, new Uint8Array(5 * 1024 * 1024 + 1)),
  ).rejects.toThrow("5MB");
});
it("rejects rotations for missing vaults or either incorrect credential", async () => {
  const v = initial.bundle.vaults[0];
  await expect(
    rotateVault(initial.bundle, crypto.randomUUID(), password, initial.recoveryKey),
  ).rejects.toThrow("見つかりません");
  await expect(
    rotateVault(initial.bundle, v.id, "wrong master password", initial.recoveryKey),
  ).rejects.toThrow();
  await expect(
    rotateVault(initial.bundle, v.id, password, encode(new Uint8Array(32))),
  ).rejects.toThrow();
});
it("rejects a forged digest of the wrong length and corrupted authenticated backup contents", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const backup = await createBackup(initial.bundle, initial.keys, [], []);
  const manifest = await seal(key, new Uint8Array(31), `veylo:backup:1:${initial.bundle.id}`);
  await expect(verifyBackup({ ...backup, manifest }, initial.recoveryKey, true)).rejects.toThrow(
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
    await expect(verifyBackup(authenticated, initial.recoveryKey, true)).rejects.toThrow();
  }
});
it("creates only a notes vault with independent item keys and random IVs", async () => {
  expect(initial.bundle.vaults.map((v) => v.kind)).toEqual(["notes"]);
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const id = crypto.randomUUID();
  const a = await encryptItem(key, v.id, 1, id, { title: "secret" });
  const b = await encryptItem(key, v.id, 1, id, { title: "secret" });
  expect(await decryptItem(key, a)).toEqual({ title: "secret" });
  expect(a.content).not.toEqual(b.content);
  const foreignKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  await expect(decryptItem(foreignKey, a)).rejects.toThrow();
});
