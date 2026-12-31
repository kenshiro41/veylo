import { parse } from "valibot";
import { expect, it } from "vite-plus/test";
import {
  deviceGrantSignTranscript,
  deviceRecoveryTranscript,
  keyBundleSchema,
  preservesPasskeyAccess,
  preservesRecoveryKeys,
  recoveryRegistrationTranscript,
  requireValue,
} from "@veylo/shared";
import legacyBackup from "../../../tests/fixtures/legacy-backup.json";
import { legacyRecoveryKey } from "./crypto.fixture";
import {
  addPasskeyWrapWithAccessKey,
  computeDeviceFingerprint,
  createBackup,
  decryptAttachment,
  decryptItem,
  decryptWorkspaceName,
  derivePasskeyKey,
  deriveRecoveryAuthKeyPair,
  deriveRecoveryPublicKey,
  enableDeviceKeyAccess,
  encryptAttachment,
  encryptItem,
  encryptWorkspaceName,
  encode,
  decode,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  newWorkspace,
  rotateVaultWithNewAccessKey,
  rotateWorkspace,
  setupSyncedVault,
  signDeviceProof,
  signTranscript,
  signRecoveryChallenge,
  unlock,
  unlockWithAccessKey,
  unlockWithPasskey,
  unlockWorkspaces,
  unwrapAccessKeyWithPasskey,
  unwrapAccessKeyWithRecovery,
  unwrapVaultAccessKeyForDevice,
  verifyBackup,
  verifyDeviceGrantSignature,
  verifyDeviceProof,
  verifyRecoverySignature,
  wrapVaultAccessKeyForDevice,
} from "./index";

it("generates non-extractable device keys, proves possession, and detects tampering", async () => {
  const deviceId = crypto.randomUUID();
  const device = await generateDeviceKeyPair(deviceId);
  expect(device.signPrivateKey.extractable).toBe(false);
  expect(device.encryptPrivateKey.extractable).toBe(false);
  expect(
    await computeDeviceFingerprint(deviceId, device.signPublicKey, device.encryptPublicKey),
  ).toBe(device.fingerprint);
  expect(
    await computeDeviceFingerprint(
      crypto.randomUUID(),
      device.signPublicKey,
      device.encryptPublicKey,
    ),
  ).not.toBe(device.fingerprint);

  const challenge = "test-challenge-123";
  const sig = await signDeviceProof(device.signPrivateKey, {
    purpose: "login",
    challenge,
    deviceId,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
  });
  expect(
    await verifyDeviceProof(device.signPublicKey, sig, {
      purpose: "login",
      challenge,
      deviceId,
      signPublicKey: device.signPublicKey,
      encryptPublicKey: device.encryptPublicKey,
    }),
  ).toBe(true);
  expect(
    await verifyDeviceProof(device.signPublicKey, sig, {
      purpose: "reauth",
      challenge,
      deviceId,
      signPublicKey: device.signPublicKey,
      encryptPublicKey: device.encryptPublicKey,
    }),
  ).toBe(false);
  expect(
    await verifyDeviceProof(device.signPublicKey, sig, {
      purpose: "login",
      challenge: "wrong",
      deviceId,
      signPublicKey: device.signPublicKey,
      encryptPublicKey: device.encryptPublicKey,
    }),
  ).toBe(false);
  expect(
    await verifyDeviceProof(device.signPublicKey, "A".repeat(86), {
      purpose: "login",
      challenge,
      deviceId,
      signPublicKey: device.signPublicKey,
      encryptPublicKey: device.encryptPublicKey,
    }),
  ).toBe(false);
});

it("wraps and unwraps VAK across devices with the selected Grant suite and rejects tampered grants", async () => {
  const recoveryKey = generateRecoveryKey();
  const created = await setupSyncedVault(recoveryKey);
  const approverId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  const approver = await generateDeviceKeyPair(approverId);
  const target = await generateDeviceKeyPair(targetId);
  const attacker = await generateDeviceKeyPair(targetId);

  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: created.vakBytes,
    userId: created.bundle.id,
    approverDeviceId: approverId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: targetId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    accessKeyVersion: 1,
  });

  expect(
    await verifyDeviceGrantSignature({
      grant,
      userId: created.bundle.id,
      approverPublicKey: approver.signPublicKey,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
    }),
  ).toBe(true);

  const unwrapped = await unwrapVaultAccessKeyForDevice({
    grant,
    userId: created.bundle.id,
    approverPublicKey: approver.signPublicKey,
    targetDevice: target,
  });
  expect(unwrapped).toStrictEqual(created.vakBytes);

  const vault = created.bundle.vaults[0];
  const note = await encryptItem(
    itemKey(created.keys, { vaultId: vault.id, keyVersion: 1 }),
    vault.id,
    1,
    crypto.randomUUID(),
    {
      title: "synced",
    },
  );
  const targetKeys = await unlockWithAccessKey(created.bundle, unwrapped);
  expect(await decryptItem(itemKey(targetKeys, note), note)).toStrictEqual({ title: "synced" });

  await expect(
    unwrapVaultAccessKeyForDevice({
      grant,
      userId: created.bundle.id,
      approverPublicKey: approver.signPublicKey,
      targetDevice: attacker,
    }),
  ).rejects.toThrow("署名");

  await expect(
    unwrapVaultAccessKeyForDevice({
      grant: { ...grant, accessKeyVersion: 2 },
      userId: created.bundle.id,
      approverPublicKey: approver.signPublicKey,
      targetDevice: target,
    }),
  ).rejects.toThrow("署名");

  await expect(
    unwrapVaultAccessKeyForDevice({
      grant,
      userId: crypto.randomUUID(),
      approverPublicKey: approver.signPublicKey,
      targetDevice: target,
    }),
  ).rejects.toThrow("署名");

  created.vakBytes.fill(0);
  unwrapped.fill(0);
});

it("derives deterministic recovery signing keys per account and verifies recovery/grant signatures", async () => {
  const recoveryKey = generateRecoveryKey();
  const userA = crypto.randomUUID();
  const userB = crypto.randomUUID();
  const pubA1 = await deriveRecoveryPublicKey(recoveryKey, userA);
  const pubA2 = await deriveRecoveryPublicKey(recoveryKey, userA);
  const pubB = await deriveRecoveryPublicKey(recoveryKey, userB);
  expect(pubA1).toBe(pubA2);
  expect(pubA1).not.toBe(pubB);

  const deviceId = crypto.randomUUID();
  const device = await generateDeviceKeyPair(deviceId);
  const recTranscript = deviceRecoveryTranscript({
    challenge: "rec-chal",
    userId: userA,
    deviceId,
    signPublicKey: device.signPublicKey,
    encryptPublicKey: device.encryptPublicKey,
    revokeOtherDevices: true,
  });
  const sig = await signRecoveryChallenge(recoveryKey, userA, recTranscript);
  expect(await verifyRecoverySignature(pubA1, sig, recTranscript)).toBe(true);
  expect(await verifyRecoverySignature(pubB, sig, recTranscript)).toBe(false);
  expect(
    await verifyRecoverySignature(
      pubA1,
      sig,
      recoveryRegistrationTranscript({
        challenge: "rec-chal",
        userId: userA,
        deviceId,
        recoveryPublicKey: pubA1,
      }),
    ),
  ).toBe(false);

  const authPair = await deriveRecoveryAuthKeyPair(recoveryKey, userA);
  expect(authPair.privateKey.extractable).toBe(false);
  const created = await setupSyncedVault(recoveryKey);
  const recoveryGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: created.vakBytes,
    userId: userA,
    approverDeviceId: deviceId,
    approverSignKey: authPair.privateKey,
    approverSignPublicKey: authPair.publicKey,
    approverKind: "recovery",
    targetDeviceId: deviceId,
    targetSignPublicKey: device.signPublicKey,
    targetEncryptPublicKey: device.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const unwrapped = await unwrapVaultAccessKeyForDevice({
    grant: recoveryGrant,
    userId: userA,
    approverPublicKey: pubA1,
    targetDevice: device,
  });
  expect(unwrapped).toStrictEqual(created.vakBytes);
});

it("supports PRF-optional passkey migration, spare PRF addition without recovery key, and VAK+VMK rotation", async () => {
  const legacyBundle = parse(keyBundleSchema, legacyBackup.bundle);
  const legacyKeys = await unlock(legacyBundle, legacyRecoveryKey);
  const vault = legacyBundle.vaults[0];
  const oldNote = await encryptItem(
    itemKey(legacyKeys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    vault.id,
    vault.keyVersion,
    crypto.randomUUID(),
    { title: "legacy" },
  );

  const migrated = await enableDeviceKeyAccess(legacyBundle, legacyRecoveryKey, legacyKeys);
  expect(migrated.bundle.kdf).toBeNull();
  expect(migrated.bundle.passkeyAccess?.credentials).toStrictEqual([]);

  const opened = await unlockWithAccessKey(migrated.bundle, migrated.vakBytes);
  expect(await decryptItem(itemKey(opened, oldNote), oldNote)).toStrictEqual({ title: "legacy" });

  const prfCred = {
    id: "prf-cred-1",
    key: await derivePasskeyKey(crypto.getRandomValues(new Uint8Array(32)), "prf-cred-1"),
  };
  const withPrf = await addPasskeyWrapWithAccessKey(
    migrated.bundle,
    migrated.vakBytes,
    prfCred,
    opened,
  );
  const fromPrf = await unwrapAccessKeyWithPasskey(withPrf, prfCred);
  expect(fromPrf).toStrictEqual(migrated.vakBytes);
  expect(await unlockWithPasskey(withPrf, prfCred)).toBeInstanceOf(Map);

  const fromRecovery = await unwrapAccessKeyWithRecovery(withPrf, legacyRecoveryKey);
  expect(fromRecovery).toStrictEqual(migrated.vakBytes);

  const rotated = await rotateVaultWithNewAccessKey(withPrf, vault.id, legacyRecoveryKey);
  expect(rotated.accessKeyVersion).toBe(2);
  expect(rotated.bundle.vaults[0].keyVersion).toBe(vault.keyVersion + 1);
  expect(rotated.vakBytes).not.toStrictEqual(migrated.vakBytes);
  expect(rotated.bundle.passkeyAccess?.credentials).toStrictEqual([]);
  await expect(unlockWithPasskey(rotated.bundle, prfCred)).rejects.toThrow(
    "このパスキーでは保管庫を開けません",
  );

  const afterRotate = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
  expect(await decryptItem(itemKey(afterRotate, oldNote), oldNote)).toStrictEqual({
    title: "legacy",
  });
  const newNote = await encryptItem(
    itemKey(afterRotate, { vaultId: vault.id, keyVersion: vault.keyVersion + 1 }),
    vault.id,
    vault.keyVersion + 1,
    crypto.randomUUID(),
    { title: "after rotate" },
  );
  expect(() => itemKey(opened, newNote)).toThrow("鍵の更新");
  await expect(decryptItem(itemKey(opened, oldNote), newNote)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await decryptItem(itemKey(afterRotate, newNote), newNote)).toStrictEqual({
    title: "after rotate",
  });
});

function flipBase64Byte(value: string) {
  const bytes = decode(value);
  bytes[0] ^= 0xff;
  return encode(bytes);
}

it("rejects tampered grant fields, re-signed key substitutions, cross-target diversions, and stale versions", async () => {
  const recoveryKey = generateRecoveryKey();
  const created = await setupSyncedVault(recoveryKey);
  const userId = created.bundle.id;
  const approverId = crypto.randomUUID();
  const targetId = crypto.randomUUID();
  const approver = await generateDeviceKeyPair(approverId);
  const target = await generateDeviceKeyPair(targetId);
  const attacker = await generateDeviceKeyPair(approverId);
  const otherTarget = await generateDeviceKeyPair(crypto.randomUUID());

  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: created.vakBytes,
    userId,
    approverDeviceId: approverId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: targetId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    accessKeyVersion: 1,
  });

  const tamperedGrants = [
    { ...grant, id: crypto.randomUUID() },
    { ...grant, approverDeviceId: crypto.randomUUID() },
    { ...grant, approverKind: "recovery" as const },
    { ...grant, ephemeralPublicKey: attacker.encryptPublicKey },
    { ...grant, wrappedKey: { ...grant.wrappedKey, iv: flipBase64Byte(grant.wrappedKey.iv) } },
    { ...grant, wrappedKey: { ...grant.wrappedKey, data: flipBase64Byte(grant.wrappedKey.data) } },
    { ...grant, signature: flipBase64Byte(grant.signature) },
    { ...grant, createdAt: grant.createdAt + 1 },
  ];
  for (const mutated of tamperedGrants) {
    await expect(
      unwrapVaultAccessKeyForDevice({
        grant: mutated,
        userId,
        approverPublicKey: approver.signPublicKey,
        targetDevice: target,
      }),
    ).rejects.toThrow("端末の鍵共有署名を検証できませんでした");
  }

  // Re-sign the same wrappedKey + ephemeralPublicKey under attacker's key without knowing VAK.
  const forgedTranscript = deviceGrantSignTranscript({
    grantId: grant.id,
    userId,
    approverDeviceId: grant.approverDeviceId,
    approverKind: grant.approverKind,
    approverSignPublicKey: attacker.signPublicKey,
    targetDeviceId: grant.targetDeviceId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    ephemeralPublicKey: grant.ephemeralPublicKey,
    wrappedKey: grant.wrappedKey,
    accessKeyVersion: grant.accessKeyVersion,
    createdAt: grant.createdAt,
  });
  const forgedSig = await signTranscript(attacker.signPrivateKey, forgedTranscript);
  const resignedGrant = { ...grant, signature: forgedSig };
  expect(
    await verifyDeviceGrantSignature({
      grant: resignedGrant,
      userId,
      approverPublicKey: attacker.signPublicKey,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
    }),
  ).toBe(true);
  await expect(
    unwrapVaultAccessKeyForDevice({
      grant: resignedGrant,
      userId,
      approverPublicKey: attacker.signPublicKey,
      targetDevice: target,
    }),
  ).rejects.toThrow(expect.objectContaining({ name: "OperationError" }));

  await expect(
    unwrapVaultAccessKeyForDevice({
      grant,
      userId,
      approverPublicKey: attacker.signPublicKey,
      targetDevice: target,
    }),
  ).rejects.toThrow("署名");
  await expect(
    unwrapVaultAccessKeyForDevice({
      grant,
      userId,
      approverPublicKey: approver.signPublicKey,
      targetDevice: otherTarget,
    }),
  ).rejects.toThrow("この端末向け");
  await expect(
    unwrapVaultAccessKeyForDevice({
      grant,
      userId,
      approverPublicKey: approver.signPublicKey,
      targetDevice: target,
      expectedAccessKeyVersion: 2,
    }),
  ).rejects.toThrow("世代");
  created.vakBytes.fill(0);
});

it("maintains multi-generation VAK+VMK rotation across items, attachments, workspaces, and backups", async () => {
  const recoveryKey = generateRecoveryKey();
  const prf1 = {
    id: "prf-v1",
    key: await derivePasskeyKey(crypto.getRandomValues(new Uint8Array(32)), "prf-v1"),
  };
  const prf2 = {
    id: "prf-v2",
    key: await derivePasskeyKey(crypto.getRandomValues(new Uint8Array(32)), "prf-v2"),
  };
  const created = await setupSyncedVault(recoveryKey, prf1);
  const vaultId = created.bundle.vaults[0].id;
  const personalName = await encryptWorkspaceName(
    requireValue(created.keys.get(vaultId)),
    vaultId,
    "My Personal Notes",
  );
  const shared = await newWorkspace(created.bundle, created.keys, "Team Space");
  const itemV1 = await encryptItem(
    itemKey(created.keys, { vaultId, keyVersion: 1 }),
    vaultId,
    1,
    crypto.randomUUID(),
    { title: "v1 note" },
  );
  const assetV1 = await encryptAttachment(
    requireValue(created.keys.get(vaultId)),
    vaultId,
    1,
    new Uint8Array([1, 2, 3]),
  );

  const rotated2 = await rotateVaultWithNewAccessKey(created.bundle, vaultId, recoveryKey, prf2);
  expect(preservesRecoveryKeys(created.bundle, rotated2.bundle)).toBe(true);
  expect(preservesPasskeyAccess(created.bundle, rotated2.bundle)).toBe(true);
  expect(preservesRecoveryKeys(rotated2.bundle, created.bundle)).toBe(false);
  expect(preservesPasskeyAccess(rotated2.bundle, created.bundle)).toBe(false);

  await expect(unlockWithAccessKey(rotated2.bundle, created.vakBytes)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(unlockWithPasskey(rotated2.bundle, prf1)).rejects.toThrow(
    "このパスキーでは保管庫を開けません",
  );
  const keys2 = await unlockWithPasskey(rotated2.bundle, prf2);
  const itemV2 = await encryptItem(
    itemKey(keys2, { vaultId, keyVersion: 2 }),
    vaultId,
    2,
    crypto.randomUUID(),
    { title: "v2 note" },
  );
  const assetV2 = await encryptAttachment(
    requireValue(keys2.get(vaultId)),
    vaultId,
    2,
    new Uint8Array([4, 5, 6]),
  );
  await expect(decryptItem(itemKey(created.keys, itemV1), itemV2)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  await expect(decryptAttachment(created.keys, assetV2)).rejects.toThrow("鍵の更新が必要です");

  const rotated3 = await rotateVaultWithNewAccessKey(rotated2.bundle, vaultId, recoveryKey);
  expect(rotated3.accessKeyVersion).toBe(3);
  expect(rotated3.bundle.vaults[0].keyVersion).toBe(3);
  expect(rotated3.bundle.passkeyAccess?.credentials).toStrictEqual([]);
  await expect(unlockWithPasskey(rotated3.bundle, prf2)).rejects.toThrow(
    "このパスキーでは保管庫を開けません",
  );

  const keys3 = await unlockWithAccessKey(rotated3.bundle, rotated3.vakBytes);
  const itemV3 = await encryptItem(
    itemKey(keys3, { vaultId, keyVersion: 3 }),
    vaultId,
    3,
    crypto.randomUUID(),
    { title: "v3 note" },
  );
  const assetV3 = await encryptAttachment(
    requireValue(keys3.get(vaultId)),
    vaultId,
    3,
    new Uint8Array([7, 8, 9]),
  );

  expect(await decryptItem(itemKey(keys3, itemV1), itemV1)).toStrictEqual({ title: "v1 note" });
  expect(await decryptItem(itemKey(keys3, itemV2), itemV2)).toStrictEqual({ title: "v2 note" });
  expect(await decryptItem(itemKey(keys3, itemV3), itemV3)).toStrictEqual({ title: "v3 note" });
  expect(await decryptAttachment(keys3, assetV1)).toStrictEqual(new Uint8Array([1, 2, 3]));
  expect(await decryptAttachment(keys3, assetV2)).toStrictEqual(new Uint8Array([4, 5, 6]));
  expect(await decryptAttachment(keys3, assetV3)).toStrictEqual(new Uint8Array([7, 8, 9]));

  const prevKeys = rotated3.bundle.vaults[0].previous.map((v) =>
    itemKey(keys3, { vaultId, keyVersion: v.keyVersion }),
  );
  expect(
    await decryptWorkspaceName(
      requireValue(keys3.get(vaultId)),
      { id: vaultId, ownerId: rotated3.bundle.id, metadata: personalName },
      prevKeys,
    ),
  ).toBe("My Personal Notes");
  await unlockWorkspaces(keys3, rotated3.bundle, [shared]);
  const rotatedShared = await rotateWorkspace(rotated3.bundle, keys3, shared);
  expect(rotatedShared.access.keyVersion).toBe(3);
  expect(rotatedShared.keyVersion).toBe(2);
  await unlockWorkspaces(created.keys, created.bundle, [shared]);
  await expect(unlockWorkspaces(created.keys, created.bundle, [rotatedShared])).rejects.toThrow(
    "鍵の更新が必要です",
  );
  await unlockWorkspaces(keys3, rotated3.bundle, [rotatedShared]);
  const sharedContent = { title: "New shared note" };
  const sharedItem = await encryptItem(
    requireValue(keys3.get(shared.id)),
    shared.id,
    2,
    crypto.randomUUID(),
    sharedContent,
  );
  await expect(decryptItem(requireValue(created.keys.get(shared.id)), sharedItem)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await decryptItem(itemKey(keys3, sharedItem), sharedItem)).toStrictEqual(sharedContent);

  const backup = await createBackup(
    rotated3.bundle,
    keys3,
    [itemV1, itemV2, itemV3],
    [assetV1, assetV2, assetV3],
    [rotatedShared],
  );
  expect((await verifyBackup(backup, recoveryKey)).backup).toStrictEqual(backup);

  created.vakBytes.fill(0);
  rotated2.vakBytes.fill(0);
  rotated3.vakBytes.fill(0);
});
