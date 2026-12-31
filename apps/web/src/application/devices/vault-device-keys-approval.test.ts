import * as v from "valibot";
import { expect, it, vi } from "vite-plus/test";
import { currentDb, registerFixtureHooks, passkey } from "@/application/account/vault-auth.fixture";
import { loadDeviceIdentity } from "@/application/devices/device-identity.client";
import {
  devicePin,
  formatApprovalRequest,
  loadDeviceTrust,
  rememberRevokedDevices,
} from "@/application/devices/device-trust.client";
import {
  approveDevice,
  createSyncedVault,
  openAccountStore,
  openVault,
  pinPeerDevice,
  rejectDevice,
  rotate,
  rotationRecipients,
  useVault,
} from "@/application/vault.client";
import {
  generateDeviceKeyPair,
  generateRecoveryKey,
  verifyDeviceGrantSignature,
} from "@veylo/crypto";
import { deviceKeyGrantSchema, keyBundleSchema, recordSchema, requireValue } from "@veylo/shared";
import { registerAccount } from "@veylo/storage";
import { jsonBody, routeFetch } from "../../../../../tests/fixtures/http";
import legacyBackup from "../../../../../tests/fixtures/legacy-backup.json";
import type { CloudStubState } from "./vault-device-keys-cloud.fixture";
import { createCloudStub, emptyCloudState } from "./vault-device-keys-cloud.fixture";
import { regOptions, prfPasskey, deviceRow } from "./vault-device-keys.fixture";

vi.mock(
  "@simplewebauthn/browser",
  async () => (await import("@/application/account/passkey-mock")).webauthn,
);

registerFixtureHooks({ seedVault: false });

function approvalRequestFor(fingerprint: string, deviceId: string) {
  return formatApprovalRequest({
    userId: requireValue(useVault.getState().bundle).id,
    deviceId,
    fingerprint,
    nonce: fingerprint,
  });
}

function stubDeviceApprovalServer(
  approverId: string,
  newDeviceId: string,
  shouldLoseResponse: () => boolean,
) {
  let approvedBody: Record<string, unknown> | undefined;
  let targetStatus: "pending" | "approved" = "pending";
  let approveCalls = 0;
  let lastPendingPins: unknown;
  let lastRenewFlag: boolean | undefined;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      if (path.endsWith("/options")) return Response.json(regOptions(approverId));
      if (path === "/api/auth/register/verify") {
        const regBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
        return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
      }
      if (path === "/api/auth/reauth/verify") return Response.json({ ok: true });
      if (path === `/api/devices/${newDeviceId}/approve`) {
        approveCalls++;
        const userId = requireValue(useVault.getState().bundle).id;
        lastPendingPins = (await loadDeviceTrust(currentDb(), userId)).pendingPins;
        const body = jsonBody(init);
        lastRenewFlag = Boolean(body.renewApproval);
        targetStatus = "approved";
        approvedBody = body;
        if (shouldLoseResponse()) throw new Error("approval response lost");
        return Response.json({ ok: true });
      }
      if (path === "/api/workspaces") return Response.json([]);
      return Response.json({ events: [], cursor: 0, more: false });
    }),
  );

  return {
    getApprovedBody: () => approvedBody,
    getTargetStatus: () => targetStatus,
    getApproveCalls: () => approveCalls,
    getLastPendingPins: () => lastPendingPins,
    getLastRenewFlag: () => lastRenewFlag,
  };
}

function failCreatingMetaKey(targetKey: string, message: string) {
  return (key: string) => {
    if (key === targetKey) throw new Error(message);
  };
}

function stubRegisterAndRecordApproveFetch(approverId: string, approveCalls: string[]) {
  const options = () => Response.json(regOptions(approverId));
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        "/api/auth/register/options": options,
        "/api/auth/reauth/options": options,
        "/api/auth/register/verify": (_path, init) => {
          const regBundle = v.parse(keyBundleSchema, jsonBody(init).bundle);
          return Response.json({ userId: regBundle.id, deviceId: approverId, approved: true });
        },
        "/api/auth/reauth/verify": () => Response.json({ ok: true }),
      },
      (path) => {
        if (path.endsWith("/approve")) approveCalls.push(path);
        return Response.json({ events: [], cursor: 0, more: false });
      },
    ),
  );
}

function stubRecordApproveOnlyFetch(approveCalls: string[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string) => {
      if (path.endsWith("/approve")) approveCalls.push(path);
      return Response.json({ ok: true });
    }),
  );
}

function stubApproveConflictRejectFetch(
  state: CloudStubState,
  cloud: ReturnType<typeof createCloudStub>,
  dev2: string,
  onReject: () => void,
) {
  vi.stubGlobal(
    "fetch",
    routeFetch(
      {
        [`/api/devices/${dev2}/approve`]: () =>
          Response.json({ error: "DEVICE_APPROVAL_CONFLICT" }, { status: 409 }),
        [`/api/devices/${dev2}/reject`]: () => {
          onReject();
          state.devices = state.devices.map((device) =>
            device.id === dev2 ? { ...device, status: "rejected" } : device,
          );
          return Response.json({ ok: true });
        },
      },
      (path, init) => cloud(path, init),
    ),
  );
}

it("approves a new pending device with verification code + ECDH grant and rejects invalid codes", async () => {
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const newDeviceId = crypto.randomUUID();
  const newPair = await generateDeviceKeyPair(newDeviceId);
  let loseResponse = true;
  const approveServer = stubDeviceApprovalServer(approverId, newDeviceId, () => loseResponse);

  await createSyncedVault(recovery);
  const pendingTarget = {
    id: newDeviceId,
    status: "pending" as const,
    signPublicKey: newPair.signPublicKey,
    encryptPublicKey: newPair.encryptPublicKey,
    keyFingerprint: newPair.fingerprint,
  };
  const request = approvalRequestFor(newPair.fingerprint, newDeviceId);
  await expect(approveDevice({ ...pendingTarget, keyFingerprint: null }, request)).rejects.toThrow(
    "承認対象端末の公開鍵が登録されていません",
  );
  await expect(approveDevice(pendingTarget, "AAAA-BBBB-CCCC-DDDD")).rejects.toThrow(
    "承認リクエストがこのアカウントまたは端末と一致しません",
  );
  const store = currentDb();
  const userId = requireValue(useVault.getState().bundle).id;
  const failPin = failCreatingMetaKey(`deviceTrust:${userId}`, "pin storage failed");
  store.meta.hook("creating", failPin);
  try {
    await expect(approveDevice(pendingTarget, request)).rejects.toThrow("pin storage failed");
    expect(approveServer.getApproveCalls()).toBe(0);
  } finally {
    store.meta.hook("creating").unsubscribe(failPin);
  }
  await expect(approveDevice(pendingTarget, request)).rejects.toThrow("approval response lost");
  expect(approveServer.getApproveCalls()).toBe(1);
  expect(approveServer.getLastPendingPins()).toStrictEqual([devicePin(newPair)]);
  expect(approveServer.getLastRenewFlag()).toBe(false);
  expect(approveServer.getTargetStatus()).toBe("approved");
  expect(await loadDeviceTrust(store, userId)).toMatchObject({
    pins: [],
    pendingPins: [devicePin(newPair)],
  });
  await expect(rotationRecipients()).rejects.toThrow("未確定の端末承認");
  loseResponse = false;
  await pinPeerDevice(
    [userId, newPair.deviceId, newPair.signPublicKey, newPair.encryptPublicKey].join("."),
  );
  expect((await loadDeviceTrust(store, userId)).pendingPins).toBeUndefined();
  expect(approveServer.getApproveCalls()).toBe(1);
  expect(
    (await loadDeviceTrust(currentDb(), requireValue(useVault.getState().bundle).id)).pins,
  ).toStrictEqual([devicePin(newPair)]);
  const approvedBody = approveServer.getApprovedBody();
  expect(approvedBody).toMatchObject({
    targetKeyFingerprint: newPair.fingerprint,
    expectedAccessKeyVersion: 1,
    grant: expect.objectContaining({ targetDeviceId: newDeviceId }) as unknown,
  });
  const storedId = v.parse(recordSchema, (await currentDb().meta.get("deviceIdentity"))?.value);
  const createdBundleId = requireValue(useVault.getState().bundle).id;
  expect(
    await verifyDeviceGrantSignature({
      grant: v.parse(deviceKeyGrantSchema, approvedBody?.grant),
      userId: createdBundleId,
      approverPublicKey: String(storedId.signPublicKey),
      targetSignPublicKey: newPair.signPublicKey,
      targetEncryptPublicKey: newPair.encryptPublicKey,
    }),
  ).toBe(true);
  await rememberRevokedDevices(store, userId, [newDeviceId]);
  await expect(approveDevice(pendingTarget, request)).rejects.toThrow("失効");
  expect(approveServer.getApproveCalls()).toBe(1);
});

it("rejects server-substituted target keys/fingerprints during device approval before calling /approve", async () => {
  const recovery = generateRecoveryKey();
  const approverId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const attackerPair = await generateDeviceKeyPair(pendingId);
  const approveCalls: string[] = [];

  stubRegisterAndRecordApproveFetch(approverId, approveCalls);

  await createSyncedVault(recovery);
  const realCode = approvalRequestFor(pendingPair.fingerprint, pendingId);
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵と確認コードが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("公開鍵と確認コードが一致しません");
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: attackerPair.signPublicKey,
        encryptPublicKey: attackerPair.encryptPublicKey,
        keyFingerprint: attackerPair.fingerprint,
      },
      realCode,
    ),
  ).rejects.toThrow("確認コードが一致しません");
  expect(approveCalls).toStrictEqual([]);
});

it("refuses approving a pending device from a non-passkeyAccess vault", async () => {
  const legacyStore = await openAccountStore(legacyBackup.bundle.id);
  registerAccount(legacyBackup.bundle.id, "local", true);
  await legacyStore.meta.put({ key: "bundle", value: legacyBackup.bundle });
  await openVault("BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc");
  const approverId = crypto.randomUUID();
  const pendingId = crypto.randomUUID();
  const pendingPair = await generateDeviceKeyPair(pendingId);
  const approveCalls: string[] = [];
  stubRecordApproveOnlyFetch(approveCalls);
  useVault.setState({
    session: {
      userId: requireValue(useVault.getState().bundle).id,
      deviceId: approverId,
      approved: true,
    },
  });
  await expect(
    approveDevice(
      {
        id: pendingId,
        status: "pending",
        signPublicKey: pendingPair.signPublicKey,
        encryptPublicKey: pendingPair.encryptPublicKey,
        keyFingerprint: pendingPair.fingerprint,
      },
      approvalRequestFor(pendingPair.fingerprint, pendingId),
    ),
  ).rejects.toThrow("パスキー解除へ移行してから");
  expect(approveCalls).toStrictEqual([]);
});

it("resolves a failed approval rejected by another device without trusting a hidden recipient", async () => {
  const dev1 = crypto.randomUUID();
  const dev2 = crypto.randomUUID();
  const peer = await generateDeviceKeyPair(dev2);
  const recovery = generateRecoveryKey();
  const state = emptyCloudState(dev1);
  const cloud = createCloudStub(state);
  let rejected = false;
  stubApproveConflictRejectFetch(state, cloud, dev2, () => {
    rejected = true;
  });
  const prf = await prfPasskey("registration-response");
  passkey.authentication.mockResolvedValue(prf.assertion);
  await createSyncedVault(recovery);
  const self = deviceRow(
    dev1,
    "Dev1",
    "approved",
    requireValue(await loadDeviceIdentity(currentDb())),
  );
  const target = { ...deviceRow(dev2, "Dev2", "approved", peer), status: "pending" as const };
  state.devices = [self, target];
  const request = approvalRequestFor(peer.fingerprint, dev2);
  await expect(approveDevice(target, request)).rejects.toThrow(
    expect.objectContaining({ code: "DEVICE_APPROVAL_CONFLICT" }),
  );
  expect((await loadDeviceTrust(currentDb(), state.bundle.id)).pins).toStrictEqual([]);
  state.devices = [self];
  await expect(rotationRecipients()).rejects.toThrow("未確定の端末承認");
  state.devices = [self, { ...target, status: "rejected" }];
  await rejectDevice(dev2, true);
  expect(rejected).toBe(false);
  const trust = await loadDeviceTrust(currentDb(), state.bundle.id);
  expect(trust.pendingPins).toBeUndefined();
  expect(trust.revoked).toContain(dev2);
  const vaultId = state.bundle.vaults[0].id;
  await rotate(vaultId, recovery, await rotationRecipients());
  expect(state.bundle.passkeyAccess?.keyVersion).toBe(2);
  expect(state.grants.has(dev2)).toBe(false);
});
