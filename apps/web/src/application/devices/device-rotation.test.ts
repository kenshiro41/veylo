import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  commitDeviceIdentity,
  prepareDeviceIdentity,
} from "@/application/devices/device-identity.client";
import {
  completeRevocationRotation,
  exchangeMigration,
  listDevicesAndRememberRevocations,
  prepareRotationGrants,
  requireCurrentRotationTargets,
  rotationRecipients,
  verifyRotationRecipients,
} from "@/application/devices/device-rotation.client";
import {
  devicePin,
  loadDeviceTrust,
  stageDeviceApprovalPin,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { setupSyncedVault, generateRecoveryKey, rotateVaultWithNewAccessKey } from "@veylo/crypto";
import { type LocalStore, createAccountStore, deleteAccountStore } from "@veylo/storage";

const storesToClean: { store: LocalStore; accountId: string }[] = [];

afterEach(async () => {
  useVault.reset();
  vi.restoreAllMocks();
  while (storesToClean.length > 0) {
    const entry = storesToClean.pop();
    if (!entry) continue;
    entry.store.close();
    await deleteAccountStore(entry.accountId);
  }
});

async function setupApprovedDevice() {
  const recoveryKey = generateRecoveryKey();
  const created = await setupSyncedVault(recoveryKey);
  const userId = created.bundle.id;
  const deviceId = crypto.randomUUID();
  const store = createAccountStore(userId);
  storesToClean.push({ store, accountId: userId });
  await store.meta.put({ key: "bundle", value: created.bundle });
  const identity = await prepareDeviceIdentity(store, deviceId);
  await commitDeviceIdentity(store, identity);
  useVault.reset({
    phase: "open",
    bundle: created.bundle,
    session: { userId, deviceId, approved: true },
  });
  return { recoveryKey, created, userId, deviceId, store, identity };
}

it("completeRevocationRotation updates only matching unresolved follow-up state", () => {
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const followUp = { userId, deviceId, revokedIds: [crypto.randomUUID()] };
  useVault.reset({ revocationRotation: followUp });

  // Mismatched confirmation does nothing
  completeRevocationRotation(
    followUp,
    { userId: crypto.randomUUID(), deviceId, recipients: [] },
    2,
  );
  expect(useVault.getState().revocationRotation?.notesKeyVersion).toBeUndefined();

  // Matching confirmation records notesKeyVersion
  completeRevocationRotation(followUp, { userId, deviceId, recipients: [] }, 2);
  expect(useVault.getState().revocationRotation?.notesKeyVersion).toBe(2);
});

it("exchangeMigration rejects unapproved or mismatched sessions", async () => {
  const { store } = await setupApprovedDevice();
  useVault.setState({ session: null });
  await expect(exchangeMigration(store, "start", "code")).rejects.toThrow("配布先が一致しません");
});

it("listDevicesAndRememberRevocations records revoked devices for active user", async () => {
  const { userId, deviceId, store, identity } = await setupApprovedDevice();
  const revokedId = crypto.randomUUID();
  vi.spyOn(api.v1.devices, "list").mockResolvedValue([
    {
      id: deviceId,
      name: "Current",
      status: "approved",
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
      keyFingerprint: identity.fingerprint,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    },
    {
      id: revokedId,
      name: "Old",
      status: "revoked",
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
      keyFingerprint: identity.fingerprint,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    },
  ]);

  const devices = await listDevicesAndRememberRevocations(store, userId);
  expect(devices).toHaveLength(2);
  expect((await loadDeviceTrust(store, userId)).revoked).toContain(revokedId);
});

it("computes, validates, and prepares rotation recipients and grants", async () => {
  const { recoveryKey, created, userId, deviceId, store, identity } = await setupApprovedDevice();

  // Unapproved session rejected
  useVault.setState({ session: { userId, deviceId, approved: false } });
  await expect(rotationRecipients(store)).rejects.toThrow(
    "配布先を確認するには承認済み端末でログインしてください",
  );

  // Restore approved session and check happy path
  useVault.setState({ session: { userId, deviceId, approved: true } });
  const confirmed = await rotationRecipients(store);
  expect(confirmed.recipients).toStrictEqual([
    { id: deviceId, keyFingerprint: identity.fingerprint },
  ]);

  // requireCurrentRotationTargets rejects userId or recipient mismatch
  await expect(
    requireCurrentRotationTargets(store, crypto.randomUUID(), confirmed),
  ).rejects.toThrow("配布先が一致しません");
  await expect(
    requireCurrentRotationTargets(store, userId, { ...confirmed, recipients: [] }),
  ).rejects.toThrow("配布先が一致しません");

  // verifyRotationRecipients validates device list against pinned targets
  const listSpy = vi.spyOn(api.v1.devices, "list").mockResolvedValue([
    {
      id: deviceId,
      name: "Current",
      status: "approved",
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
      keyFingerprint: identity.fingerprint,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    },
  ]);
  const verified = await verifyRotationRecipients(store, userId, confirmed);
  expect(verified.targets).toStrictEqual([devicePin(identity)]);

  // Duplicate device IDs or mismatched key rejected
  listSpy.mockResolvedValueOnce([
    {
      id: deviceId,
      name: "Dup1",
      status: "approved",
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
      keyFingerprint: identity.fingerprint,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    },
    {
      id: deviceId,
      name: "Dup2",
      status: "approved",
      signPublicKey: identity.signPublicKey,
      encryptPublicKey: identity.encryptPublicKey,
      keyFingerprint: identity.fingerprint,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    },
  ]);
  await expect(verifyRotationRecipients(store, userId, confirmed)).rejects.toThrow(
    "配布先が一致しません",
  );

  listSpy.mockResolvedValueOnce([]);
  await expect(verifyRotationRecipients(store, userId, confirmed)).rejects.toThrow(
    "配布先が一致しません",
  );

  // prepareRotationGrants with string recoveryKey and with rotated recoveryKey
  const vaultId = created.bundle.vaults[0].id;
  const rotated = await rotateVaultWithNewAccessKey(created.bundle, vaultId, recoveryKey);
  const body = await prepareRotationGrants(store, verified, rotated, {
    baseVersion: 1,
    recoveryKey,
  });
  expect(body.grants).toHaveLength(1);
  expect(body.recoveryChange).toBeUndefined();

  vi.spyOn(api.v1.workspaces, "recovery").mockResolvedValue([]);
  const nextRecoveryKey = generateRecoveryKey();
  const rotated2 = await rotateVaultWithNewAccessKey(created.bundle, vaultId, {
    recoveryKey,
    nextRecoveryKey,
  });
  const bodyWithRecovery = await prepareRotationGrants(store, verified, rotated2, {
    baseVersion: 1,
    recoveryKey: { recoveryKey, nextRecoveryKey },
  });
  expect(bodyWithRecovery.recoveryChange?.recoveryPublicKey).toBeTruthy();

  // Uncertain pending pin blocks rotation
  await stageDeviceApprovalPin(store, userId, {
    id: crypto.randomUUID(),
    signPublicKey: identity.signPublicKey,
    encryptPublicKey: identity.encryptPublicKey,
    keyFingerprint: identity.fingerprint,
  });
  await expect(rotationRecipients(store)).rejects.toThrow("未確定の端末承認を再試行");

  // Revoked current device blocks rotation
  await rememberRevokedDevices(store, userId, [deviceId]);
  await expect(rotationRecipients(store)).rejects.toThrow("この端末の暗号鍵を確認できません");
});
