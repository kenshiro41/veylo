import { vi, expect, it } from "vite-plus/test";
import { formatVerificationCode } from "@veylo/shared";
import { REAUTH_LIFETIME } from "../../../../packages/auth/src/index";
import { vak, recoveryKey, signedSelfGrant, mockDevicesById } from "./api-device-keys.fixture";
import {
  registerFixtureHooks,
  accounts,
  bundle,
  userId,
  deviceId,
  session,
  call,
  result,
  authHeaders,
  makeDeviceProof,
  generateDeviceKeyPair,
  deriveRecoveryAuthKeyPair,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

it("verifies verification code and signed ECDH grant when approving a pending device", async () => {
  const approver = await generateDeviceKeyPair(deviceId);
  const pendingId = crypto.randomUUID();
  const pending = await generateDeviceKeyPair(pendingId);
  expect(formatVerificationCode(pending.fingerprint)).toMatch(
    /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/,
  );
  accounts.deviceById.mockImplementation(
    mockDevicesById([
      {
        id: pendingId,
        userId,
        status: "pending",
        signPublicKey: pending.signPublicKey,
        encryptPublicKey: pending.encryptPublicKey,
        keyFingerprint: pending.fingerprint,
      },
      {
        id: deviceId,
        userId,
        status: "approved",
        signPublicKey: approver.signPublicKey,
        encryptPublicKey: approver.encryptPublicKey,
        keyFingerprint: approver.fingerprint,
      },
    ]),
  );
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: pendingId,
    targetSignPublicKey: pending.signPublicKey,
    targetEncryptPublicKey: pending.encryptPublicKey,
    accessKeyVersion: 1,
  });
  expect(
    await result(
      await call(`/devices/${pendingId}/approve`, {
        targetKeyFingerprint: "X".repeat(43),
        expectedAccessKeyVersion: 1,
        grant,
      }),
    ),
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  accounts.approveDevice.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(`/devices/${pendingId}/approve`, {
        targetKeyFingerprint: pending.fingerprint,
        expectedAccessKeyVersion: 1,
        grant,
      }),
    ),
  ).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.approveDevice).toHaveBeenCalledWith(userId, pendingId, {
    approverDeviceId: deviceId,
    targetKeyFingerprint: pending.fingerprint,
    expectedAccessKeyVersion: 1,
    grant,
  });
  expect(
    (await call(`/devices/${pendingId}/approve`, { targetKeyFingerprint: pending.fingerprint }))
      .status,
  ).toBe(400);
  expect((await call(`/devices/${pendingId}/approve`, { grant })).status).toBe(400);
  accounts.deviceById.mockResolvedValueOnce({
    id: pendingId,
    userId,
    status: "pending",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  expect(
    await result(
      await call(`/devices/${pendingId}/approve`, {
        targetKeyFingerprint: pending.fingerprint,
        expectedAccessKeyVersion: 1,
        grant,
      }),
    ),
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
});

it("requires ECDSA deviceProof on grant/claim and accepts valid self-grant", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  const grant = await signedSelfGrant(pair);
  accounts.upsertSelfGrant.mockResolvedValueOnce(true);
  expect(await result(await call("/devices/grant/self", { grant }))).toStrictEqual({
    status: 200,
    body: { ok: true },
  });

  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "claim-ch",
  });
  const { deviceProof } = await makeDeviceProof("device-grant", "claim-ch", deviceId, pair);
  accounts.deviceById.mockResolvedValueOnce({
    id: deviceId,
    userId,
    status: "revoked",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  expect(
    await result(await call("/devices/grant/claim", { deviceProof }, "POST", authHeaders)),
  ).toMatchObject({
    status: 403,
    body: { error: "DEVICE_APPROVAL_REQUIRED" },
  });
  expect(accounts.getDeviceGrant).not.toHaveBeenCalled();
  const attacker = await makeDeviceProof("device-grant", "claim-ch", deviceId);
  expect(
    (await call("/devices/grant/claim", { deviceProof: attacker.deviceProof }, "POST", authHeaders))
      .status,
  ).toBe(403);
  accounts.getDeviceGrant.mockResolvedValueOnce({
    grant,
    approverSignPublicKey: pair.signPublicKey,
  });
  expect(
    await result(await call("/devices/grant/claim", { deviceProof }, "POST", authHeaders)),
  ).toStrictEqual({
    status: 200,
    body: { grant, approverSignPublicKey: pair.signPublicKey },
  });
});

it("rejects stale reauth on grant/options and grant/claim even with a valid ECDSA deviceProof", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  const grant = await signedSelfGrant(pair);

  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "approved" },
  });
  expect(await result(await call("/devices/grant/options", {}, "POST", authHeaders))).toStrictEqual(
    {
      status: 403,
      body: { error: "REAUTH_REQUIRED" },
    },
  );

  const { deviceProof } = await makeDeviceProof("device-grant", "claim-ch", deviceId, pair);
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "approved" },
  });
  expect(
    await result(await call("/devices/grant/claim", { deviceProof }, "POST", authHeaders)),
  ).toStrictEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();
  expect(accounts.getDeviceGrant).not.toHaveBeenCalled();

  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  expect((await call("/devices/grant/options", {}, "POST", authHeaders)).status).toBe(200);
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "claim-ch",
  });
  accounts.getDeviceGrant.mockResolvedValueOnce({
    grant,
    approverSignPublicKey: pair.signPublicKey,
  });
  expect(
    await result(await call("/devices/grant/claim", { deviceProof }, "POST", authHeaders)),
  ).toStrictEqual({
    status: 200,
    body: { grant, approverSignPublicKey: pair.signPublicKey },
  });
});

it("rejects forged, replayed, cross-device/user, and unauthorized device key grants at API routes", async () => {
  const approver = await generateDeviceKeyPair(deviceId);
  const pendingId = crypto.randomUUID();
  const pending = await generateDeviceKeyPair(pendingId);
  const otherId = crypto.randomUUID();
  const other = await generateDeviceKeyPair(otherId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);

  accounts.deviceById.mockImplementation(
    mockDevicesById([
      {
        id: pendingId,
        userId,
        status: "pending",
        signPublicKey: pending.signPublicKey,
        encryptPublicKey: pending.encryptPublicKey,
        keyFingerprint: pending.fingerprint,
      },
      {
        id: deviceId,
        userId,
        status: "approved",
        signPublicKey: approver.signPublicKey,
        encryptPublicKey: approver.encryptPublicKey,
        keyFingerprint: approver.fingerprint,
      },
    ]),
  );

  const validApproveGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: pendingId,
    targetSignPublicKey: pending.signPublicKey,
    targetEncryptPublicKey: pending.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const badGrants = [
    { ...validApproveGrant, approverDeviceId: otherId },
    { ...validApproveGrant, targetDeviceId: otherId },
    { ...validApproveGrant, approverKind: "recovery" as const },
    { ...validApproveGrant, accessKeyVersion: 2 },
    { ...validApproveGrant, signature: "A".repeat(86) },
    await wrapVaultAccessKeyForDevice({
      vakBytes: vak,
      userId: crypto.randomUUID(),
      approverDeviceId: deviceId,
      approverSignKey: approver.signPrivateKey,
      approverSignPublicKey: approver.signPublicKey,
      targetDeviceId: pendingId,
      targetSignPublicKey: pending.signPublicKey,
      targetEncryptPublicKey: pending.encryptPublicKey,
      accessKeyVersion: 1,
    }),
  ];
  for (const grant of badGrants) {
    expect(
      (
        await call(`/devices/${pendingId}/approve`, {
          targetKeyFingerprint: pending.fingerprint,
          expectedAccessKeyVersion: 1,
          grant,
        })
      ).status,
    ).toBe(403);
  }
  accounts.approveDevice.mockResolvedValueOnce(false);
  expect(
    (
      await call(`/devices/${pendingId}/approve`, {
        targetKeyFingerprint: pending.fingerprint,
        expectedAccessKeyVersion: 1,
        grant: validApproveGrant,
      })
    ).status,
  ).toBe(409);

  // /devices/grant/self negative cases
  const selfGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: approver.signPublicKey,
    targetEncryptPublicKey: approver.encryptPublicKey,
    accessKeyVersion: 1,
  });
  expect(
    (await call("/devices/grant/self", { grant: { ...selfGrant, accessKeyVersion: 2 } })).status,
  ).toBe(409);
  expect(
    (await call("/devices/grant/self", { grant: { ...selfGrant, approverDeviceId: otherId } }))
      .status,
  ).toBe(403);
  expect(
    (await call("/devices/grant/self", { grant: { ...selfGrant, targetDeviceId: otherId } }))
      .status,
  ).toBe(403);
  expect(
    (
      await call("/devices/grant/self", {
        grant: await wrapVaultAccessKeyForDevice({
          vakBytes: vak,
          userId: crypto.randomUUID(),
          approverDeviceId: deviceId,
          approverSignKey: approver.signPrivateKey,
          approverSignPublicKey: approver.signPublicKey,
          targetDeviceId: deviceId,
          targetSignPublicKey: approver.signPublicKey,
          targetEncryptPublicKey: approver.encryptPublicKey,
          accessKeyVersion: 1,
        }),
      })
    ).status,
  ).toBe(403);
  const recoveryGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: recoveryAuth.privateKey,
    approverSignPublicKey: recoveryAuth.publicKey,
    approverKind: "recovery",
    targetDeviceId: deviceId,
    targetSignPublicKey: approver.signPublicKey,
    targetEncryptPublicKey: approver.encryptPublicKey,
    accessKeyVersion: 1,
  });
  expect((await call("/devices/grant/self", { grant: recoveryGrant })).status).toBe(409);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: recoveryAuth.publicKey,
    accessKeyVersion: 1,
  });
  expect(
    (await call("/devices/grant/self", { grant: { ...recoveryGrant, signature: "A".repeat(86) } }))
      .status,
  ).toBe(403);

  // /devices/grant/claim negative cases
  const claimProof = await makeDeviceProof("device-grant", "claim-ch", deviceId, approver);
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: "other-session",
    deviceId,
    challenge: "claim-ch",
  });
  expect(
    (
      await call(
        "/devices/grant/claim",
        { deviceProof: claimProof.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(400);
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "claim-ch",
  });
  const wrongPurposeProof = await makeDeviceProof("login", "claim-ch", deviceId, approver);
  expect(
    (
      await call(
        "/devices/grant/claim",
        { deviceProof: wrongPurposeProof.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(403);
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "claim-ch",
  });
  accounts.getDeviceGrant.mockResolvedValueOnce(undefined);
  expect(
    (
      await call(
        "/devices/grant/claim",
        { deviceProof: claimProof.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(404);

  // /keys accessKeyVersion and grant validation negative cases
  const syncedV2 = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 2,
      recovery: bundle.vaults[0].recovery,
      credentials: [],
    },
  };
  expect((await call("/keys", { bundle: syncedV2, baseVersion: 1 })).status).toBe(400);
  expect(
    (
      await call("/keys", {
        bundle,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [selfGrant],
      })
    ).status,
  ).toBe(400);
  accounts.approvedDevicesWithKeys.mockResolvedValue([
    {
      id: deviceId,
      signPublicKey: approver.signPublicKey,
      encryptPublicKey: approver.encryptPublicKey,
      keyFingerprint: approver.fingerprint,
    },
    {
      id: otherId,
      signPublicKey: other.signPublicKey,
      encryptPublicKey: other.encryptPublicKey,
      keyFingerprint: other.fingerprint,
    },
  ]);
  const gSelfV2 = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: approver.signPublicKey,
    targetEncryptPublicKey: approver.encryptPublicKey,
    accessKeyVersion: 2,
  });
  const gUnknownV2 = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: approver.signPrivateKey,
    approverSignPublicKey: approver.signPublicKey,
    targetDeviceId: crypto.randomUUID(),
    targetSignPublicKey: other.signPublicKey,
    targetEncryptPublicKey: other.encryptPublicKey,
    accessKeyVersion: 2,
  });
  expect(
    (
      await call("/keys", {
        bundle: syncedV2,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [gSelfV2, gSelfV2],
      })
    ).status,
  ).toBe(400);
  expect(
    (
      await call("/keys", {
        bundle: syncedV2,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [gSelfV2, gUnknownV2],
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await call("/keys", {
        bundle: syncedV2,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [selfGrant],
      })
    ).status,
  ).toBe(403);
});
