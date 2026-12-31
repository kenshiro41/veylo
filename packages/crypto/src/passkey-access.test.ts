import { parse } from "valibot";
import { assert, expect, it, onTestFinished, vi } from "vite-plus/test";
import { encryptedItemSchema, keyBundleSchema } from "@veylo/shared";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { legacyRecoveryKey } from "./crypto.fixture";
import {
  addPasskeyWrapWithAccessKey,
  createBackup,
  decryptItem,
  derivePasskeyKey,
  enableDeviceKeyAccess,
  generateRecoveryKey,
  itemKey,
  removePasskeyWrap,
  rotateVaultWithNewAccessKey,
  seal,
  setupVault,
  unlock,
  unlockWithPasskey,
  verifyBackup,
} from "./index";

async function credential(id: string, prf = crypto.getRandomValues(new Uint8Array(32))) {
  return { id, key: await derivePasskeyKey(prf, id) };
}

it("keeps previous generations and recovery backups readable and migrates legacy KDF wraps", async () => {
  const legacyBundle = parse(keyBundleSchema, legacyBackup.bundle);
  const keys = await unlock(legacyBundle, legacyRecoveryKey);
  const vault = legacyBundle.vaults[0];
  const first = await credential("first");
  const { bundle: next, vakBytes } = await enableDeviceKeyAccess(
    legacyBundle,
    legacyRecoveryKey,
    keys,
    first,
  );
  vakBytes.fill(0);
  expect(next.kdf).toBeNull();
  const historical = parse(encryptedItemSchema, legacyBackup.items[0]);
  const opened = await unlockWithPasskey(next, first);
  expect(await decryptItem(itemKey(opened, historical), historical)).toMatchObject({
    title: "旧メモ",
  });
  const second = await credential("second");
  const { bundle: added, vakBytes: addedVak } = await enableDeviceKeyAccess(
    next,
    legacyRecoveryKey,
    opened,
    second,
  );
  addedVak.fill(0);
  const rotated = await rotateVaultWithNewAccessKey(added, vault.id, legacyRecoveryKey, second);
  rotated.vakBytes.fill(0);
  const restoredKeys = await unlockWithPasskey(rotated.bundle, second);
  expect(await decryptItem(itemKey(restoredKeys, historical), historical)).toMatchObject({
    title: "旧メモ",
  });
  const backup = await createBackup(rotated.bundle, restoredKeys, [historical], []);
  expect((await verifyBackup(backup, legacyRecoveryKey)).backup).toStrictEqual(backup);
  await expect(unlockWithPasskey(rotated.bundle, first)).rejects.toThrow("開けません");
});

it("removes spare passkey wraps while forbidding removing the last credential, and supports replaceCredentials", async () => {
  const first = await credential("first");
  const second = await credential("second");
  const created = await setupVault(generateRecoveryKey(), first);
  const added = await addPasskeyWrapWithAccessKey(
    created.bundle,
    created.vakBytes,
    second,
    created.keys,
  );
  const removed = await removePasskeyWrap(added, first.id);
  expect(removed.passkeyAccess?.credentials.map((entry) => entry.id)).toStrictEqual([second.id]);
  await expect(unlockWithPasskey(removed, first)).rejects.toThrow("開けません");
  await expect(unlockWithPasskey(removed, second)).resolves.toBeInstanceOf(Map);
  assert(removed.passkeyAccess, "passkeyAccess missing");
  const { keyVersion: _ignored, ...legacyPasskeyAccess } = removed.passkeyAccess;
  await expect(
    unlockWithPasskey({ ...removed, passkeyAccess: legacyPasskeyAccess }, second),
  ).resolves.toBeInstanceOf(Map);
  await expect(removePasskeyWrap(removed, second.id)).rejects.toThrow("最後の有効なパスキー");

  const third = await credential("third");
  const replaced = await enableDeviceKeyAccess(removed, created.recoveryKey, created.keys, {
    credential: third,
    replaceCredentials: true,
  });
  replaced.vakBytes.fill(0);
  expect(replaced.bundle.passkeyAccess?.credentials.map((entry) => entry.id)).toStrictEqual([
    third.id,
  ]);
  await expect(unlockWithPasskey(replaced.bundle, second)).rejects.toThrow("開けません");
  await expect(unlockWithPasskey(replaced.bundle, third)).resolves.toBeInstanceOf(Map);
  created.vakBytes.fill(0);
  created.keys.clear();
});

it("rejects an authenticated credential wrap that does not contain a 256-bit key", async () => {
  const first = await credential("first");
  const { bundle, vakBytes } = await setupVault(generateRecoveryKey(), first);
  vakBytes.fill(0);
  const key = await seal(
    first.key,
    new Uint8Array(16),
    JSON.stringify(["veylo", 1, "vault-access", bundle.id, first.id]),
  );
  assert(bundle.passkeyAccess, "passkey setup did not produce wraps");
  await expect(
    unlockWithPasskey(
      {
        ...bundle,
        passkeyAccess: { ...bundle.passkeyAccess, credentials: [{ id: first.id, key }] },
      },
      first,
    ),
  ).rejects.toThrow("一致しません");
});

it("rejects missing or incorrect PRF, substituted wraps and mismatched recovery keys", async () => {
  const first = await credential("first");
  const { bundle, keys, recoveryKey, vakBytes } = await setupVault(generateRecoveryKey(), first);
  vakBytes.fill(0);
  await expect(derivePasskeyKey(new Uint8Array(31), first.id)).rejects.toThrow("不正");
  await expect(unlockWithPasskey(bundle, { ...first, id: "another" })).rejects.toThrow(
    "開けません",
  );
  await expect(unlockWithPasskey(bundle, await credential(first.id))).rejects.toThrow(
    "一致しません",
  );
  await expect(unlockWithPasskey({ ...bundle, id: crypto.randomUUID() }, first)).rejects.toThrow(
    "一致しません",
  );
  await expect(enableDeviceKeyAccess(bundle, "A".repeat(43), keys, first)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(enableDeviceKeyAccess(bundle, recoveryKey, new Map(), first)).rejects.toThrow(
    "鍵の更新が必要です",
  );
  await expect(enableDeviceKeyAccess(bundle, "A".repeat(43), keys)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  keys.clear();
});

it("zeroizes transient decrypted VAK buffers after addPasskeyWrapWithAccessKey verifies the wrap", async () => {
  const first = await credential("first");
  const initial = await setupVault(generateRecoveryKey(), first);
  const second = await credential("second");
  const decryptedKeyBuffers = spyDecrypted32ByteBuffers();
  onTestFinished(() => {
    vi.restoreAllMocks();
    initial.vakBytes.fill(0);
    initial.keys.clear();
  });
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
});

function spyDecrypted32ByteBuffers() {
  const originalDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  const decryptedKeyBuffers: Uint8Array[] = [];
  vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
    const buffer = await originalDecrypt(...args);
    if (buffer.byteLength === 32) decryptedKeyBuffers.push(new Uint8Array(buffer));
    return buffer;
  });
  return decryptedKeyBuffers;
}
