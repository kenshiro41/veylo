import { expect, it } from "vite-plus/test";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { requireValue } from "../../../tests/fixtures/required";
import { registerFixtureHooks, initial, password } from "./crypto.fixture";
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
  seal,
} from "./index";
registerFixtureHooks();
it("authenticates ciphertext, AAD and tombstones", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const a = await encryptItem(key, v.id, 1, crypto.randomUUID(), "secret");
  for (const changed of [
    { ...a, deleted: true },
    { ...a, id: crypto.randomUUID() },
    { ...a, keyVersion: 2 },
    { ...a, cryptoVersion: 2 },
    { ...a, updatedAt: a.updatedAt + 1 },
    {
      ...a,
      content: {
        ...a.content,
        data: `${a.content.data[0] === "A" ? "B" : "A"}${a.content.data.slice(1)}`,
      },
    },
  ])
    await expect(decryptItem(key, changed)).rejects.toThrow();
});
it("rejects a wrong password and KDF downgrade", async () => {
  await expect(unlock(initial.bundle, "wrong password")).rejects.toThrow();
  await expect(
    unlock({ ...initial.bundle, kdf: { ...initial.bundle.kdf, memory: 1024 } }, password),
  ).rejects.toThrow();
});
it("checks recovery key length and accepts whitespace surrounding a pasted key", async () => {
  await expect(unlock(initial.bundle, "short-recovery-key", true)).rejects.toThrow("復旧キー");
  await expect(unlock(initial.bundle, ` ${initial.recoveryKey}\n`, true)).resolves.toBeInstanceOf(
    Map,
  );
});
it.each([16, 32])("rejects a mismatched %d-byte master wrap before rotation", async (length) => {
  const bundle = structuredClone(initial.bundle);
  const vault = bundle.vaults[0];
  const kek = await derive(password, bundle.kdf);
  vault.master = await seal(
    kek,
    crypto.getRandomValues(new Uint8Array(length)),
    JSON.stringify(["veylo", 1, "vmk", bundle.id, vault.id, vault.keyVersion, "master"]),
  );
  await expect(rotateVault(bundle, vault.id, password, initial.recoveryKey)).rejects.toThrow(
    length === 16 ? "鍵の長さ" : "鍵が一致しません",
  );
});
it("rewraps keys on master change and recovers with an independent key", async () => {
  const changed = await changePassword(initial.bundle, password, "a new and strong password");
  await expect(unlock(changed, password)).rejects.toThrow();
  expect((await unlock(changed, "a new and strong password")).has(changed.vaults[0].id)).toBe(true);
  expect((await unlock(changed, initial.recoveryKey, true)).has(changed.vaults[0].id)).toBe(true);
  const recovered = await changePassword(changed, initial.recoveryKey, password, true);
  await expect(unlock(recovered, password)).resolves.toBeInstanceOf(Map);
});
it("rotates VMKs while keeping encrypted history decryptable", async () => {
  const v = initial.bundle.vaults[0];
  const item = await encryptItem(
    requireValue(initial.keys.get(v.id)),
    v.id,
    1,
    crypto.randomUUID(),
    "history",
  );
  const next = await rotateVault(initial.bundle, v.id, password, initial.recoveryKey);
  const keys = await unlock(next, password);
  expect(next.vaults[0].keyVersion).toBe(2);
  expect(await decryptItem(itemKey(keys, item), item)).toBe("history");
  const rewrapped = await changePassword(next, password, "rotated master password");
  const reopened = await unlock(rewrapped, "rotated master password");
  expect(await decryptItem(itemKey(reopened, item), item)).toBe("history");
});
it("authenticates a complete backup including encrypted attachments", async () => {
  const v = initial.bundle.vaults[0];
  const key = requireValue(initial.keys.get(v.id));
  const item = await encryptItem(key, v.id, 1, crypto.randomUUID(), "backup");
  const asset = await encryptAttachment(key, v.id, 1, new Uint8Array([1, 2, 3]));
  expect(await decryptAttachment(initial.keys, asset)).toEqual(new Uint8Array([1, 2, 3]));
  const backup = await createBackup(initial.bundle, initial.keys, [item], [asset]);
  await expect(verifyBackup(JSON.parse(JSON.stringify(backup)), password)).resolves.toHaveProperty(
    "keys",
  );
  await expect(verifyBackup({ ...backup, items: [] }, password)).rejects.toThrow();
  await expect(verifyBackup(backup, initial.recoveryKey, true)).resolves.toHaveProperty("keys");
});
it("preserves existing two-vault encrypted backups and key rewrapping", async () => {
  const { backup, keys } = await verifyBackup(legacyBackup, "legacy test master password");
  expect(backup.bundle.vaults).toHaveLength(2);
  expect(backup.items).toHaveLength(2);
  const values = await Promise.all(
    backup.items.map((item) => decryptItem(itemKey(keys, item), item)),
  );
  expect(values).toContainEqual(expect.objectContaining({ title: "旧メモ" }) as unknown);
  const changed = await changePassword(
    backup.bundle,
    "legacy test master password",
    "new legacy master password",
  );
  const reopened = await unlock(changed, "new legacy master password");
  for (let i = 0; i < backup.items.length; i++)
    expect(await decryptItem(itemKey(reopened, backup.items[i]), backup.items[i])).toEqual(
      values[i],
    );
});
