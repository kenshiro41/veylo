import { afterEach, expect, it } from "vite-plus/test";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import {
  approvalConfirmation,
  formatApprovalConfirmation,
  verifyApprovalConfirmation,
} from "@/application/devices/device-approval.client";
import { rememberRevokedDevices } from "@/application/devices/device-trust.client";
import {
  encode,
  generateDeviceKeyPair,
  verifyApprovalConfirmationMac,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import {
  approvalLifetimeMs,
  type DeviceGrantClaimResponse,
  type DeviceKeyGrant,
  type KeyResponse,
  type OobApprovalRequest,
  requireValue,
} from "@veylo/shared";
import { type LocalStore, createAccountStore, deleteAccountStore } from "@veylo/storage";

const storesToClean: { store: LocalStore; accountId: string }[] = [];

afterEach(async () => {
  while (storesToClean.length > 0) {
    const entry = storesToClean.pop();
    if (!entry) continue;
    entry.store.close();
    await deleteAccountStore(entry.accountId);
  }
});

async function makeFixture() {
  const userId = crypto.randomUUID();
  const targetDeviceId = crypto.randomUUID();
  const approverDeviceId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const targetKeys = await generateDeviceKeyPair(targetDeviceId);
  const approverKeys = await generateDeviceKeyPair(approverDeviceId);
  const request = {
    userId,
    deviceId: targetDeviceId,
    fingerprint: targetKeys.fingerprint,
    nonce: encode(crypto.getRandomValues(new Uint8Array(32))),
  };
  const approver = {
    id: approverDeviceId,
    signPublicKey: approverKeys.signPublicKey,
    encryptPublicKey: approverKeys.encryptPublicKey,
    keyFingerprint: approverKeys.fingerprint,
  };
  const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
  const grant: DeviceKeyGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: crypto.getRandomValues(new Uint8Array(32)),
    userId,
    targetDeviceId,
    targetSignPublicKey: targetKeys.signPublicKey,
    targetEncryptPublicKey: targetKeys.encryptPublicKey,
    approverDeviceId,
    approverSignKey: approverKeys.signPrivateKey,
    approverSignPublicKey: approverKeys.signPublicKey,
    approverKind: "device",
    accessKeyVersion: 2,
  });
  const keys: KeyResponse = {
    version: 3,
    bundle: {
      v: 1,
      id: userId,
      kdf: null,
      vaults: [
        {
          id: vaultId,
          kind: "notes",
          keyVersion: 1,
          master: envelope,
          recovery: envelope,
          previous: [],
        },
      ],
      passkeyAccess: {
        v: 1,
        keyVersion: 2,
        recovery: envelope,
        credentials: [],
      },
    },
  };
  const claimed: DeviceGrantClaimResponse = {
    grant,
    approverSignPublicKey: approverKeys.signPublicKey,
    recoveryPublicKey: null,
    targetSignPublicKey: targetKeys.signPublicKey,
    targetEncryptPublicKey: targetKeys.encryptPublicKey,
  };
  const store = createAccountStore(userId);
  storesToClean.push({ store, accountId: userId });
  return {
    userId,
    targetDeviceId,
    approverDeviceId,
    request,
    approver,
    grant,
    keys,
    claimed,
    store,
  };
}

it("formats and verifies valid manual approval confirmations and rejects tampered or mismatched inputs", async () => {
  const { userId, targetDeviceId, request, approver, grant, keys, claimed, store } =
    await makeFixture();

  const confirmation = await formatApprovalConfirmation(request, approver, grant, keys);
  const verified = await verifyApprovalConfirmation({
    store,
    request,
    confirmation,
    claimed,
    keys,
  });
  expect(verified).toStrictEqual(approver);

  // Invalid confirmation format
  await expect(
    verifyApprovalConfirmation({
      store,
      request,
      confirmation: "bad-format",
      claimed,
      keys,
    }),
  ).rejects.toThrow("承認確認情報の形式が一致しません");

  // Mismatched approver / user / target
  await expect(
    verifyApprovalConfirmation({
      store,
      request,
      confirmation,
      claimed: { ...claimed, approverSignPublicKey: "B".repeat(43) },
      keys,
    }),
  ).rejects.toThrow("承認確認情報が一致しません");

  // Access key version mismatch (also covers bundle without passkeyAccess)
  await expect(
    verifyApprovalConfirmation({
      store,
      request,
      confirmation,
      claimed,
      keys: {
        ...keys,
        bundle: { ...keys.bundle, passkeyAccess: undefined },
      },
    }),
  ).rejects.toThrow("端末の鍵共有世代が一致しません");

  // Stale / mismatched digest
  const parts = confirmation.split(".");
  parts[3] = encode(crypto.getRandomValues(new Uint8Array(32)));
  await expect(
    verifyApprovalConfirmation({
      store,
      request,
      confirmation: parts.join("."),
      claimed,
      keys,
    }),
  ).rejects.toThrow("承認確認情報が古いか一致しません");

  // Revoked target device
  await rememberRevokedDevices(store, userId, [targetDeviceId]);
  await expect(
    verifyApprovalConfirmation({
      store,
      request,
      confirmation,
      claimed,
      keys,
    }),
  ).rejects.toThrow("この端末は失効済みです");
});

it("builds both manual confirmation strings and OOB confirmation receipts", async () => {
  const { userId, targetDeviceId, request, approver, grant, keys, claimed } = await makeFixture();

  const manual = await approvalConfirmation({ request, approver, grant, keys });
  expect(manual.confirmation).toBe(
    await formatApprovalConfirmation(request, approver, grant, keys),
  );
  expect("receipt" in manual).toBe(false);

  const oobPayload = createOobApprovalPayload();
  const oobRequest: OobApprovalRequest = {
    version: 2,
    method: "oob",
    requestId: oobPayload.requestId,
    userId,
    targetDeviceId,
    targetSignPublicKey: claimed.targetSignPublicKey,
    targetEncryptPublicKey: claimed.targetEncryptPublicKey,
    targetFingerprint: request.fingerprint,
    issuedAt: Date.now(),
    expiresAt: Date.now() + approvalLifetimeMs,
  };
  const oobResult = await approvalConfirmation({
    request,
    approver,
    grant,
    keys,
    oob: {
      request: oobRequest,
      secret: oobPayload.secret,
      deadline: performance.now() + 60_000,
      assertOwned: () => undefined,
    },
  });
  expect(oobResult.confirmation).toBe("");
  expect(oobResult.receipt?.requestId).toBe(oobRequest.requestId);
  expect(oobResult.receipt?.approverEncryptPublicKey).toBe(approver.encryptPublicKey);
  expect(oobResult.receipt?.bundleVersion).toBe(keys.version);
  expect(
    await verifyApprovalConfirmationMac(
      oobPayload.secret,
      { request: oobRequest, approver, grant, keys },
      requireValue(oobResult.receipt).confirmationMac,
    ),
  ).toBe(true);
});
