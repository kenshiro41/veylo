import { expect, it } from "vite-plus/test";
import {
  decryptAccountDisplayName,
  encryptAccountDisplayName,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  unlockWithAccessKey,
} from "./index";

it("encrypts and decrypts the account display name bound to the account ID", async () => {
  const first = await setupSyncedVault(generateRecoveryKey());
  const second = await setupSyncedVault(generateRecoveryKey());
  const encrypted = await encryptAccountDisplayName(
    first.bundle,
    first.keys,
    "  仕事用アカウント  ",
  );
  expect(await decryptAccountDisplayName(first.bundle, first.keys, encrypted)).toBe(
    "仕事用アカウント",
  );
  expect(await decryptAccountDisplayName(first.bundle, first.keys, null)).toBeUndefined();
  expect(await decryptAccountDisplayName(first.bundle, first.keys, undefined)).toBeUndefined();
  // Cross-account decryption must fail due to both different VMK and AAD account ID binding.
  await expect(decryptAccountDisplayName(second.bundle, second.keys, encrypted)).rejects.toThrow();
  await expect(
    decryptAccountDisplayName({ ...first.bundle, id: second.bundle.id }, first.keys, encrypted),
  ).rejects.toThrow();
  // Invalid display names are rejected before encryption.
  await expect(encryptAccountDisplayName(first.bundle, first.keys, "   ")).rejects.toThrow();
  await expect(encryptAccountDisplayName(first.bundle, first.keys, "alice\nbob")).rejects.toThrow();
});

it("decrypts an existing encrypted display name after personal VMK rotation", async () => {
  const recoveryKey = generateRecoveryKey();
  const initial = await setupSyncedVault(recoveryKey);
  const encrypted = await encryptAccountDisplayName(initial.bundle, initial.keys, "個人用");
  const rotated = await rotateVaultWithNewAccessKey(
    initial.bundle,
    initial.bundle.vaults[0].id,
    recoveryKey,
  );
  const unlocked = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
  try {
    expect(await decryptAccountDisplayName(rotated.bundle, unlocked, encrypted)).toBe("個人用");
  } finally {
    rotated.vakBytes.fill(0);
    initial.vakBytes.fill(0);
  }
});
