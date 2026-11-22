import { expect, it } from "vite-plus/test";
import {
  deviceGrantSignTranscript,
  deviceRecoveryTranscript,
  recoveryRegistrationTranscript,
} from "@veylo/shared";
import {
  addPasskeyWrapWithAccessKey,
  computeDeviceFingerprint,
  decryptItem,
  derivePasskeyKey,
  deriveRecoveryAuthKeyPair,
  deriveRecoveryPublicKey,
  enableDeviceKeyAccess,
  encryptItem,
  encode,
  decode,
  generateDeviceKeyPair,
  generateRecoveryKey,
  itemKey,
  rotateVaultWithNewAccessKey,
  setup,
  setupSyncedVault,
  signDeviceProof,
  signRecoveryChallenge,
  unlock,
  unlockWithAccessKey,
  unlockWithPasskey,
  unwrapAccessKeyWithPasskey,
  unwrapAccessKeyWithRecovery,
  unwrapVaultAccessKeyForDevice,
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

it("wraps and unwraps VAK across devices with ECDH+HKDF+AES-GCM and rejects tampered grants", async () => {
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
  expect(unwrapped).toEqual(created.vakBytes);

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
  expect(await decryptItem(itemKey(targetKeys, note), note)).toEqual({ title: "synced" });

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

it("derives deterministic Ed25519 recovery keys per account and verifies recovery/grant signatures", async () => {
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
  expect(unwrapped).toEqual(created.vakBytes);
});

it("supports PRF-optional passkey migration, spare PRF addition without recovery key, and VAK+VMK rotation", async () => {
  const legacy = await setup("a long legacy master password");
  const vault = legacy.bundle.vaults[0];
  const oldNote = await encryptItem(
    itemKey(legacy.keys, { vaultId: vault.id, keyVersion: 1 }),
    vault.id,
    1,
    crypto.randomUUID(),
    { title: "legacy" },
  );

  const migrated = await enableDeviceKeyAccess(legacy.bundle, legacy.recoveryKey, legacy.keys);
  expect(migrated.bundle.kdf).toBeNull();
  expect(migrated.bundle.passkeyAccess?.credentials).toEqual([]);
  await expect(unlock(migrated.bundle, "a long legacy master password")).rejects.toThrow(
    "パスキー",
  );

  const opened = await unlockWithAccessKey(migrated.bundle, migrated.vakBytes);
  expect(await decryptItem(itemKey(opened, oldNote), oldNote)).toEqual({ title: "legacy" });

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
  expect(fromPrf).toEqual(migrated.vakBytes);
  expect(await unlockWithPasskey(withPrf, prfCred)).toBeInstanceOf(Map);

  const fromRecovery = await unwrapAccessKeyWithRecovery(withPrf, legacy.recoveryKey);
  expect(fromRecovery).toEqual(migrated.vakBytes);

  const rotated = await rotateVaultWithNewAccessKey(withPrf, vault.id, legacy.recoveryKey);
  expect(rotated.accessKeyVersion).toBe(2);
  expect(rotated.bundle.vaults[0].keyVersion).toBe(2);
  expect(rotated.vakBytes).not.toEqual(migrated.vakBytes);
  expect(rotated.bundle.passkeyAccess?.credentials).toEqual([]);
  await expect(unlockWithPasskey(rotated.bundle, prfCred)).rejects.toThrow();

  const afterRotate = await unlockWithAccessKey(rotated.bundle, rotated.vakBytes);
  expect(await decryptItem(itemKey(afterRotate, oldNote), oldNote)).toEqual({ title: "legacy" });
  const newNote = await encryptItem(
    itemKey(afterRotate, { vaultId: vault.id, keyVersion: 2 }),
    vault.id,
    2,
    crypto.randomUUID(),
    { title: "after rotate" },
  );
  expect(() => itemKey(opened, newNote)).toThrow("鍵の更新");
  await expect(decryptItem(itemKey(opened, oldNote), newNote)).rejects.toThrow();
  expect(await decryptItem(itemKey(afterRotate, newNote), newNote)).toEqual({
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
    ).rejects.toThrow();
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
  const forgedSig = encode(
    new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        attacker.signPrivateKey,
        new TextEncoder().encode(forgedTranscript),
      ),
    ),
  );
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
  ).rejects.toThrow();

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
