import { expect, it, vi } from "vite-plus/test";
import {
  addPasskeyWrapWithAccessKey,
  changePassword,
  createBackup,
  decryptItem,
  derivePasskeyKey,
  enablePasskeyAccess,
  encryptItem,
  generateRecoveryKey,
  itemKey,
  rotateVault,
  seal,
  setup,
  setupSyncedVault,
  unlock,
  unlockWithPasskey,
  verifyBackup,
} from "./index";

const password = "correct master password for migration";
async function credential(id: string, prf = crypto.getRandomValues(new Uint8Array(32))) {
  return { id, key: await derivePasskeyKey(prf, id) };
}

it("keeps previous generations and recovery backups readable and replaces password wraps", async () => {
  const initial = await setup(password);
  const vault = initial.bundle.vaults[0];
  const legacy = await rotateVault(initial.bundle, vault.id, password, initial.recoveryKey);
  const keys = await unlock(legacy, password);
  const first = await credential("first");
  const next = await enablePasskeyAccess(legacy, initial.recoveryKey, first, keys);
  expect(next.kdf).toBeNull();
  await expect(unlock(next, password)).rejects.toThrow("パスキー");
  await expect(changePassword(next, initial.recoveryKey, password, true)).rejects.toThrow(
    "変更できません",
  );
  const historical = await encryptItem(
    itemKey(keys, { vaultId: vault.id, keyVersion: 1 }),
    vault.id,
    1,
    crypto.randomUUID(),
    { text: "before rotation" },
  );
  const opened = await unlockWithPasskey(next, first);
  expect(await decryptItem(itemKey(opened, historical), historical)).toEqual({
    text: "before rotation",
  });
  const second = await credential("second");
  const added = await enablePasskeyAccess(next, initial.recoveryKey, second, keys);
  const rotated = await rotateVault(added, vault.id, "", initial.recoveryKey);
  const restoredKeys = await unlockWithPasskey(rotated, second);
  expect(await decryptItem(itemKey(restoredKeys, historical), historical)).toEqual({
    text: "before rotation",
  });
  const backup = await createBackup(rotated, restoredKeys, [historical], []);
  expect((await verifyBackup(backup, initial.recoveryKey, true)).backup).toEqual(backup);
  expect(await unlockWithPasskey(rotated, first)).toBeInstanceOf(Map);
});

it("rejects an authenticated credential wrap that does not contain a 256-bit key", async () => {
  const { bundle, keys, recoveryKey } = await setup(password);
  const first = await credential("first");
  const next = await enablePasskeyAccess(bundle, recoveryKey, first, keys);
  const key = await seal(
    first.key,
    new Uint8Array(16),
    JSON.stringify(["veylo", 1, "vault-access", bundle.id, first.id]),
  );
  if (!next.passkeyAccess) throw new Error("passkey setup did not produce wraps");
  await expect(
    unlockWithPasskey(
      {
        ...next,
        passkeyAccess: { ...next.passkeyAccess, credentials: [{ id: first.id, key }] },
      },
      first,
    ),
  ).rejects.toThrow("一致しません");
});

it("rejects missing or incorrect PRF, substituted wraps and mismatched recovery keys", async () => {
  const { bundle, keys, recoveryKey } = await setup(password);
  const first = await credential("first");
  const next = await enablePasskeyAccess(bundle, recoveryKey, first, keys);
  await expect(derivePasskeyKey(new Uint8Array(31), first.id)).rejects.toThrow("不正");
  await expect(unlockWithPasskey(next, { ...first, id: "another" })).rejects.toThrow("開けません");
  await expect(unlockWithPasskey(next, await credential(first.id))).rejects.toThrow("一致しません");
  await expect(unlockWithPasskey({ ...next, id: crypto.randomUUID() }, first)).rejects.toThrow(
    "一致しません",
  );
  await expect(enablePasskeyAccess(bundle, "A".repeat(43), first, keys)).rejects.toThrow();
  await expect(enablePasskeyAccess(bundle, recoveryKey, first, new Map())).rejects.toThrow();
  await expect(enablePasskeyAccess(next, "A".repeat(43), first, keys)).rejects.toThrow();
});

it("zeroizes transient decrypted VAK buffers after addPasskeyWrapWithAccessKey verifies the wrap", async () => {
  const first = await credential("first");
  const initial = await setupSyncedVault(generateRecoveryKey(), first);
  const second = await credential("second");
  const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const decryptedKeyBuffers: Uint8Array[] = [];
  const decryptSpy = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const buffer = await originalDecrypt(...args);
    if (buffer.byteLength === 32) decryptedKeyBuffers.push(new Uint8Array(buffer));
    return buffer;
  });
  try {
    const updated = await addPasskeyWrapWithAccessKey(
      initial.bundle,
      initial.vakBytes,
      second,
      initial.keys,
    );
    expect(decryptedKeyBuffers.length).toBeGreaterThan(0);
    expect(decryptedKeyBuffers.every((buf) => buf.every((byte) => byte === 0))).toBe(true);
    const opened = await unlockWithPasskey(updated, second);
    opened.clear();
  } finally {
    decryptSpy.mockRestore();
    initial.vakBytes.fill(0);
    initial.keys.clear();
  }
});
