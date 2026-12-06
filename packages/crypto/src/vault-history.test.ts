import { expect, it } from "vite-plus/test";
import { requireValue } from "@veylo/shared";
import { fullLegacyVault } from "../../../tests/fixtures/personal-key-history";
import {
  createBackup,
  decryptAttachment,
  decryptItem,
  encryptAttachment,
  encryptItem,
  itemKey,
  rotateVaultWithNewAccessKey,
  unlock,
  unlockWithAccessKey,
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
  expect((await verifyBackup(oldBackup, recoveryKey)).backup.items).toEqual([draft]);

  const migrated = await rotateVaultWithNewAccessKey(old, vault.id, recoveryKey);
  const root = requireValue(migrated.bundle.vaults[0].history);
  expect(root.keyVersions).toHaveLength(101);
  const migratedKeys = await unlock(migrated.bundle, recoveryKey);
  const inline = await createBackup(migrated.bundle, migratedKeys, [draft], [attachment]);
  expect(inline.history).toEqual([]);
  expect((await verifyBackup(inline, recoveryKey)).backup.items).toEqual([draft]);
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
  expect(next.bundle.vaults[0].history?.keyVersions).toEqual([102]);

  await expect(unlock(next.bundle, recoveryKey)).rejects.toThrow();
  await expect(unlockWithAccessKey(next.bundle, vakBytes, async () => root)).rejects.toThrow();
  const restored = await unlockWithAccessKey(next.bundle, next.vakBytes, async () => root);
  expect(await decryptItem(itemKey(restored, draft), draft)).toEqual({ title: "draft" });
  expect(await decryptAttachment(restored, attachment)).toEqual(new Uint8Array([1, 2]));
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
  expect((await verifyBackup(backup, recoveryKey)).backup.history).toEqual([root]);
  await expect(verifyBackup({ ...backup, history: [] }, recoveryKey)).rejects.toThrow();
  await expect(verifyBackup({ ...backup, history: [root, root] }, recoveryKey)).rejects.toThrow();
});
