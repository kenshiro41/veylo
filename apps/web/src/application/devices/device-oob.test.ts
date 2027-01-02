import { afterEach, expect, it, vi } from "vite-plus/test";
import { incomingApproval } from "@/application/devices/approval-secret.client";
import { createOobApprovalPayload } from "@/application/devices/device-approval-payload.client";
import {
  commitDeviceIdentity,
  prepareDeviceIdentity,
} from "@/application/devices/device-identity.client";
import {
  assertApprovalFresh,
  startOobApproval,
  switchToManualApproval,
  verifyOobConfirmation,
  verifyOobTarget,
} from "@/application/devices/device-oob.client";
import {
  loadApprovalRequest,
  prepareApprovalRequest,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import { VaultRuntime, useVault } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import {
  encode,
  generateDeviceKeyPair,
  signApprovalConfirmation,
  signApprovalRequest,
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
  incomingApproval.clear();
  useVault.reset();
  vi.restoreAllMocks();
  while (storesToClean.length > 0) {
    const entry = storesToClean.pop();
    if (!entry) continue;
    entry.store.close();
    await deleteAccountStore(entry.accountId);
  }
});

async function setupPendingRuntime() {
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const store = createAccountStore(userId);
  storesToClean.push({ store, accountId: userId });
  const identity = await prepareDeviceIdentity(store, deviceId);
  await commitDeviceIdentity(store, identity);
  const runtime = new VaultRuntime();
  runtime.store = store;
  runtime.accountId = userId;
  const session = { userId, deviceId, approved: false };
  const initialRequest = requireValue(await prepareApprovalRequest(store, session, identity));
  useVault.reset({
    phase: "locked",
    session,
    approvalRequest: initialRequest,
  });
  return { userId, deviceId, store, identity, runtime, session, initialRequest };
}

it("assertApprovalFresh accepts fresh requests and rejects future, expired, or past-deadline ones", () => {
  const now = Date.now();
  const payload = createOobApprovalPayload();
  const base: OobApprovalRequest = {
    version: 2,
    method: "oob",
    requestId: payload.requestId,
    userId: crypto.randomUUID(),
    targetDeviceId: crypto.randomUUID(),
    targetSignPublicKey: "A".repeat(43),
    targetEncryptPublicKey: "B".repeat(43),
    targetFingerprint: "C".repeat(43),
    issuedAt: now - 1000,
    expiresAt: now + 60_000,
  };
  expect(() => assertApprovalFresh(base)).not.toThrow();
  expect(() => assertApprovalFresh({ ...base, issuedAt: now + 10_000 })).toThrow(
    "承認リクエストの有効期限が切れました",
  );
  expect(() => assertApprovalFresh({ ...base, expiresAt: now - 1 })).toThrow(
    "承認リクエストの有効期限が切れました",
  );
  expect(() => assertApprovalFresh(base, performance.now() - 1)).toThrow(
    "承認リクエストの有効期限が切れました",
  );
});

it("starts OOB approval, respects automatic guards, and switches back to manual approval", async () => {
  const { deviceId, store, runtime, session, initialRequest } = await setupPendingRuntime();

  // Automatic mode skips when already approved or manualSelected
  useVault.setState({ session: { ...session, approved: true } });
  await startOobApproval(runtime, true);
  expect(runtime.oobApproval).toBeUndefined();

  useVault.setState({
    session,
    approvalRequest: { ...initialRequest, manualSelected: true },
  });
  await startOobApproval(runtime, true);
  expect(runtime.oobApproval).toBeUndefined();

  // Happy path automatic upgrade to OOB
  useVault.setState({ session, approvalRequest: initialRequest });
  const optionsSpy = vi.spyOn(api.v1.devices.approval, "options").mockResolvedValue({
    deviceId,
    challenge: encode(crypto.getRandomValues(new Uint8Array(32))),
    previousRequestId: null,
  });
  const registerSpy = vi.spyOn(api.v1.devices.approval, "register").mockResolvedValue(undefined);

  await startOobApproval(runtime, true);
  expect(optionsSpy).toHaveBeenCalledTimes(1);
  expect(registerSpy).toHaveBeenCalledTimes(1);
  expect(runtime.oobApproval?.request.targetDeviceId).toBe(deviceId);
  expect(useVault.getState().approvalRequest?.method).toBe("oob");

  // Switch from OOB back to manual cancels previous request on server
  const prevReqId = requireValue(runtime.oobApproval).request.requestId;
  optionsSpy.mockResolvedValueOnce({
    deviceId,
    challenge: encode(crypto.getRandomValues(new Uint8Array(32))),
    previousRequestId: prevReqId,
  });
  const cancelSpy = vi.spyOn(api.v1.devices.approval, "cancel").mockResolvedValue(undefined);

  await switchToManualApproval(runtime);
  expect(cancelSpy).toHaveBeenCalledTimes(1);
  expect(runtime.oobApproval).toBeUndefined();
  expect(useVault.getState().approvalRequest?.method).toBeUndefined();
  expect(useVault.getState().approvalRequest?.manualSelected).toBe(true);
  expect((await loadApprovalRequest(store, session))?.method).toBeUndefined();

  // Switch to manual when already manual skips server cancel
  cancelSpy.mockClear();
  await switchToManualApproval(runtime);
  expect(cancelSpy).not.toHaveBeenCalled();

  // Errors when server returns mismatched deviceId
  optionsSpy.mockResolvedValueOnce({
    deviceId: crypto.randomUUID(),
    challenge: encode(crypto.getRandomValues(new Uint8Array(32))),
    previousRequestId: null,
  });
  await expect(startOobApproval(runtime, false)).rejects.toThrow("端末が変更されました");

  // Errors when session changes during startOobApproval
  useVault.setState({ session: { ...session, deviceId: crypto.randomUUID() } });
  await expect(startOobApproval(runtime, false)).rejects.toThrow("端末の暗号鍵が一致しません");
});

it("verifies OOB target and OOB confirmation, rejecting tampered records and revoked devices", async () => {
  const userId = crypto.randomUUID();
  const targetDeviceId = crypto.randomUUID();
  const approverDeviceId = crypto.randomUUID();
  const vaultId = crypto.randomUUID();
  const store = createAccountStore(userId);
  storesToClean.push({ store, accountId: userId });

  const targetKeys = await generateDeviceKeyPair(targetDeviceId);
  const approverKeys = await generateDeviceKeyPair(approverDeviceId);
  const targetPin = {
    id: targetDeviceId,
    signPublicKey: targetKeys.signPublicKey,
    encryptPublicKey: targetKeys.encryptPublicKey,
    keyFingerprint: targetKeys.fingerprint,
  };
  const approverPin = {
    id: approverDeviceId,
    signPublicKey: approverKeys.signPublicKey,
    encryptPublicKey: approverKeys.encryptPublicKey,
    keyFingerprint: approverKeys.fingerprint,
  };

  const payload = createOobApprovalPayload();
  const request: OobApprovalRequest = {
    version: 2,
    method: "oob",
    requestId: payload.requestId,
    userId,
    targetDeviceId,
    targetSignPublicKey: targetKeys.signPublicKey,
    targetEncryptPublicKey: targetKeys.encryptPublicKey,
    targetFingerprint: targetKeys.fingerprint,
    issuedAt: Date.now() - 1000,
    expiresAt: Date.now() - 1000 + approvalLifetimeMs,
  };
  const requestMac = await signApprovalRequest(payload.secret, request);

  // Missing incomingApproval owner
  await expect(verifyOobTarget({ store, userId, pin: targetPin, payload })).rejects.toThrow(
    "承認リクエストが変更されました",
  );

  // Set incoming approval owner
  incomingApproval.publish({ payload, deadline: performance.now() + approvalLifetimeMs });
  const readSpy = vi.spyOn(api.v1.devices.approval, "read").mockResolvedValue({
    request,
    requestMac,
  });

  const authorized = await verifyOobTarget({ store, userId, pin: targetPin, payload });
  expect(authorized.request).toStrictEqual(request);
  expect(() => authorized.assertOwned()).not.toThrow();

  // Bad MAC
  readSpy.mockResolvedValueOnce({ request, requestMac: "A".repeat(43) });
  await expect(verifyOobTarget({ store, userId, pin: targetPin, payload })).rejects.toThrow(
    "承認リクエストを照合できません",
  );

  // Mismatched public key
  readSpy.mockResolvedValueOnce({
    request: { ...request, targetSignPublicKey: "Z".repeat(43) },
    requestMac,
  });
  await expect(verifyOobTarget({ store, userId, pin: targetPin, payload })).rejects.toThrow(
    "承認対象端末の公開鍵が一致しません",
  );

  // Clearing incoming approval invalidates assertOwned
  incomingApproval.clear();
  expect(() => authorized.assertOwned()).toThrow("承認リクエストが変更されました");

  // verifyOobConfirmation happy path + failure cases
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
    accessKeyVersion: 1,
  });
  const keys: KeyResponse = {
    version: 2,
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
        keyVersion: 1,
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
  const marker = {
    userId,
    deviceId: targetDeviceId,
    fingerprint: targetKeys.fingerprint,
    nonce: payload.requestId,
    method: "oob" as const,
  };
  const active = { payload, request, deadline: performance.now() + 60_000 };
  const confirmationMac = await signApprovalConfirmation(payload.secret, {
    request,
    approver: approverPin,
    grant,
    keys,
  });
  const receipt = {
    requestId: request.requestId,
    grantId: grant.id,
    confirmationMac,
    approverEncryptPublicKey: approverKeys.encryptPublicKey,
    bundleVersion: keys.version,
  };
  const receiptSpy = vi.spyOn(api.v1.devices.approval, "receipt").mockResolvedValue(receipt);

  const verifiedPin = await verifyOobConfirmation({ store, marker, active, claimed, keys });
  expect(verifiedPin).toStrictEqual(approverPin);

  // Marker mismatch
  await expect(
    verifyOobConfirmation({
      store,
      marker: { ...marker, method: undefined },
      active,
      claimed,
      keys,
    }),
  ).rejects.toThrow("端末の承認リクエストが変更されました");

  // Receipt mismatch
  receiptSpy.mockResolvedValueOnce({ ...receipt, bundleVersion: 99 });
  await expect(verifyOobConfirmation({ store, marker, active, claimed, keys })).rejects.toThrow(
    "承認確認情報が一致しません",
  );

  // Tampered confirmation MAC
  receiptSpy.mockResolvedValueOnce({ ...receipt, confirmationMac: "A".repeat(43) });
  await expect(verifyOobConfirmation({ store, marker, active, claimed, keys })).rejects.toThrow(
    "承認確認情報が一致しません",
  );

  // Revoked target device
  await rememberRevokedDevices(store, userId, [targetDeviceId]);
  await expect(verifyOobConfirmation({ store, marker, active, claimed, keys })).rejects.toThrow(
    "この端末は失効済みです",
  );
});
