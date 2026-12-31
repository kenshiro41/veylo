import { expect, it } from "vite-plus/test";
import { preservesRecoveryKeys, requireValue } from "@veylo/shared";
import { fullLegacyVault } from "../../../tests/fixtures/personal-key-history";
import {
  createBackup,
  decryptAttachment,
  decryptItem,
  encryptAttachment,
  encryptItem,
  generateRecoveryKey,
  itemKey,
  rotateVaultWithNewAccessKey,
  unlock,
  unlockWithAccessKey,
  unwrapAccessKeyWithRecovery,
  verifyBackup,
} from "./index";

it("rotates a full legacy personal vault, restores backups and detects lost history", async () => {
  const { recoveryKey, vault, bundle: old, vakBytes } = await fullLegacyVault();
  const legacy = await unlock(old, recoveryKey);
  const draftKey = itemKey(legacy, { vaultId: vault.id, keyVersion: 1 });
  const draft = await encryptItem(draftKey, vault.id, 1, crypto.randomUUID(), { title: "draft" });
  const attachment = await encryptAttachment(draftKey, vault.id, 1, new Uint8Array([1, 2]));
  const oldBackup = await createBackup(old, legacy, [draft], [attachment]);
  expect(oldBackup.version).toBe(1);
  expect((await verifyBackup(oldBackup, recoveryKey)).backup.items).toStrictEqual([draft]);

  const migrated = await rotateVaultWithNewAccessKey(old, vault.id, recoveryKey);
  const root = requireValue(migrated.bundle.vaults[0].history);
  expect(root.keyVersions).toHaveLength(101);
  const migratedKeys = await unlock(migrated.bundle, recoveryKey);
  const inline = await createBackup(migrated.bundle, migratedKeys, [draft], [attachment]);
  expect(inline.history).toStrictEqual([]);
  expect((await verifyBackup(inline, recoveryKey)).backup.items).toStrictEqual([draft]);
  await expect(
    createBackup(
      migrated.bundle,
      migratedKeys,
      [draft],
      [attachment],
      undefined,
      undefined,
      undefined,
      [root],
    ),
  ).rejects.toThrow("バックアップの鍵履歴の参照が不正");
  const next = await rotateVaultWithNewAccessKey(migrated.bundle, vault.id, recoveryKey);
  expect(next.bundle.vaults[0].keyVersion).toBe(103);
  expect(next.bundle.vaults[0].history?.keyVersions).toStrictEqual([102]);

  await expect(unlock(next.bundle, recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
  await expect(unlockWithAccessKey(next.bundle, vakBytes, async () => root)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const restored = await unlockWithAccessKey(next.bundle, next.vakBytes, async () => root);
  expect(await decryptItem(itemKey(restored, draft), draft)).toStrictEqual({ title: "draft" });
  expect(await decryptAttachment(restored, attachment)).toStrictEqual(new Uint8Array([1, 2]));
  const backup = await createBackup(
    next.bundle,
    restored,
    [draft],
    [attachment],
    undefined,
    undefined,
    undefined,
    [root],
  );
  expect(backup.version).toBe(2);
  expect((await verifyBackup(backup, recoveryKey)).backup.history).toStrictEqual([root]);
  await expect(verifyBackup({ ...backup, history: [] }, recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "ValiError" }),
  );
  await expect(verifyBackup({ ...backup, history: [root, root] }, recoveryKey)).rejects.toThrow(
    "バックアップの鍵履歴が重複しています",
  );
});

it("reissues the recovery root across the history boundary without exposing new data to old keys", async () => {
  const { recoveryKey, vault, bundle, vakBytes } = await fullLegacyVault();
  const original = await unlock(bundle, recoveryKey);
  const retired = itemKey(original, { vaultId: vault.id, keyVersion: 1 });
  const file = await encryptAttachment(retired, vault.id, 1, new Uint8Array([2, 3]));
  const nextRecoveryKey = generateRecoveryKey();
  const first = await rotateVaultWithNewAccessKey(bundle, vault.id, {
    recoveryKey,
    nextRecoveryKey,
  });
  const root = requireValue(first.bundle.vaults[0].history);
  const replacement = generateRecoveryKey();
  const second = await rotateVaultWithNewAccessKey(first.bundle, vault.id, {
    recoveryKey: nextRecoveryKey,
    nextRecoveryKey: replacement,
  });
  expect(preservesRecoveryKeys(bundle, first.bundle)).toBe(true);
  expect(preservesRecoveryKeys(first.bundle, second.bundle)).toBe(true);
  expect(preservesRecoveryKeys(bundle, second.bundle)).toBe(true);
  expect(second.bundle.passkeyAccess?.recoveryVersion).toBe(3);
  const keys = await unlock(second.bundle, replacement, async () => root);
  const fresh = await encryptItem(
    requireValue(keys.get(vault.id)),
    vault.id,
    103,
    crypto.randomUUID(),
    { title: "new" },
  );
  const backup = await createBackup(
    second.bundle,
    keys,
    [fresh],
    [file],
    undefined,
    undefined,
    undefined,
    [root],
  );
  const restored = await verifyBackup(backup, replacement);
  expect(await decryptAttachment(restored.keys, file)).toStrictEqual(new Uint8Array([2, 3]));
  await expect(decryptItem(requireValue(original.get(vault.id)), fresh)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  for (const obsolete of [recoveryKey, nextRecoveryKey]) {
    await expect(unwrapAccessKeyWithRecovery(second.bundle, obsolete)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    await expect(verifyBackup(backup, obsolete)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
  }
  for (const prior of [vakBytes, first.vakBytes]) {
    await expect(unlockWithAccessKey(second.bundle, prior, async () => root)).rejects.toThrow(
      expect.objectContaining({ name: "OperationError" }),
    );
    prior.fill(0);
  }
  second.vakBytes.fill(0);
});

it("rejects reuse, inconsistent source wraps and altered recovery generations", async () => {
  const { recoveryKey, vault, bundle, vakBytes } = await fullLegacyVault();
  vakBytes.fill(0);
  await expect(
    rotateVaultWithNewAccessKey(bundle, vault.id, {
      recoveryKey,
      nextRecoveryKey: " " + recoveryKey,
    }),
  ).rejects.toThrow("異なる復旧キー");
  const change = { recoveryKey, nextRecoveryKey: generateRecoveryKey() };
  const damaged = structuredClone(bundle);
  damaged.vaults[0].previous[0].master = vault.recovery;
  await expect(rotateVaultWithNewAccessKey(damaged, vault.id, change)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const rotated = await rotateVaultWithNewAccessKey(bundle, vault.id, change);
  rotated.vakBytes.fill(0);
  requireValue(rotated.bundle.passkeyAccess).recoveryVersion = 1;
  await expect(unwrapAccessKeyWithRecovery(rotated.bundle, change.nextRecoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});
