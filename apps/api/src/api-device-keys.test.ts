import { vi, expect, it } from "vite-plus/test";
vi.mock("@veylo/db", async () => {
  const { accounts, items } = await import("./api-mocks");
  return {
    D1AccountRepository: function () {
      return accounts;
    },
    D1ItemRepository: function () {
      return items;
    },
  };
});
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);
import {
  registerFixtureHooks,
  accounts,
  webauthn,
  bundle,
  userId,
  deviceId,
  session,
  call,
  result,
  authentication,
  authHeaders,
  authResponse,
  makeDeviceProof,
  generateDeviceKeyPair,
  deriveRecoveryAuthKeyPair,
  signRecoveryChallenge,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";
import {
  deviceRecoveryTranscript,
  formatVerificationCode,
  loginOptionsResponseSchema,
  recoveryRegistrationTranscript,
  registrationOptionsSchema,
} from "@veylo/shared";
import { randomToken } from "../../../packages/auth/src/index";

registerFixtureHooks();

const vak = new Uint8Array(32).fill(7);
const recoveryKey = randomToken();

it("rejects invalid deviceProof on login and reauth before touching credential counters", async () => {
  authentication();
  const enrolled = await generateDeviceKeyPair(deviceId);
  const attacker = await generateDeviceKeyPair(deviceId);
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  const wrongKey = await makeDeviceProof("login", "challenge", deviceId, attacker);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, ...wrongKey },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  const wrongPurpose = await makeDeviceProof("reauth", "challenge", deviceId, enrolled);
  expect(
    (
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: wrongPurpose.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(403);
  const wrongReauth = await makeDeviceProof("reauth", "challenge", deviceId, attacker);
  expect(
    (
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: wrongReauth.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(403);
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
});

it("handles wiped local keys and revoked-race safely in login/options and login/verify", async () => {
  const enrolled = await generateDeviceKeyPair(deviceId);
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "c-login" });
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
    keyFingerprint: enrolled.fingerprint,
  });
  const freshOpts = await result(
    await call("/auth/login/options", { knownDeviceId: null }, "POST", authHeaders),
  );
  expect(freshOpts.status).toBe(200);
  expect(freshOpts.body).toMatchObject({ newDevice: true, enrollDeviceKey: false });
  expect(loginOptionsResponseSchema.partial().parse(freshOpts.body).deviceId).not.toBe(deviceId);

  authentication();
  const { deviceProof } = await makeDeviceProof("login", "challenge", deviceId, enrolled);
  accounts.deviceByTokenHash.mockResolvedValueOnce({
    id: deviceId,
    userId,
    status: "revoked",
    signPublicKey: enrolled.signPublicKey,
    encryptPublicKey: enrolled.encryptPublicKey,
  });
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
});

it("enrolls legacy approved device once on reauth", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("reauth", "challenge", deviceId);
  expect(
    (
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(200);
  expect(accounts.enrollDeviceKey).toHaveBeenCalledWith(userId, deviceId, {
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  expect(accounts.reauthenticate).toHaveBeenCalledWith(session.id);
});

it("verifies verification code and signed ECDH grant when approving a pending device", async () => {
  const approver = await generateDeviceKeyPair(deviceId);
  const pendingId = crypto.randomUUID();
  const pending = await generateDeviceKeyPair(pendingId);
  expect(formatVerificationCode(pending.fingerprint)).toMatch(
    /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/,
  );
  accounts.deviceById.mockImplementation(async (_u: string, id: string) =>
    id === pendingId
      ? {
          id: pendingId,
          userId,
          status: "pending",
          signPublicKey: pending.signPublicKey,
          encryptPublicKey: pending.encryptPublicKey,
          keyFingerprint: pending.fingerprint,
        }
      : {
          id: deviceId,
          userId,
          status: "approved",
          signPublicKey: approver.signPublicKey,
          encryptPublicKey: approver.encryptPublicKey,
          keyFingerprint: approver.fingerprint,
        },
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
  ).toEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  accounts.approveDevice.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(`/devices/${pendingId}/approve`, {
        targetKeyFingerprint: pending.fingerprint,
        expectedAccessKeyVersion: 1,
        grant,
      }),
    ),
  ).toEqual({ status: 200, body: { ok: true } });
  expect(accounts.approveDevice).toHaveBeenCalledWith(userId, pendingId, {
    approverDeviceId: deviceId,
    targetKeyFingerprint: pending.fingerprint,
    expectedAccessKeyVersion: 1,
    grant,
  });
  accounts.approveDevice.mockResolvedValueOnce(true);
  expect(
    (await call(`/devices/${pendingId}/approve`, { targetKeyFingerprint: pending.fingerprint }))
      .status,
  ).toBe(200);
  const syncedBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 1,
      recovery: bundle.vaults[0].recovery,
      credentials: [],
    },
  };
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle: syncedBundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  expect(
    (await call(`/devices/${pendingId}/approve`, { targetKeyFingerprint: pending.fingerprint }))
      .status,
  ).toBe(400);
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
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  accounts.upsertSelfGrant.mockResolvedValueOnce(true);
  expect(await result(await call("/devices/grant/self", { grant }))).toEqual({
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
  ).toEqual({
    status: 200,
    body: { grant, approverSignPublicKey: pair.signPublicKey },
  });
});

it("registers recovery public key once with dual proof (device + Ed25519)", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "reg-rec",
  });
  const regProof = await makeDeviceProof("register-recovery", "reg-rec", deviceId, pair);
  const regSig = await signRecoveryChallenge(
    recoveryKey,
    userId,
    recoveryRegistrationTranscript({
      challenge: "reg-rec",
      userId,
      deviceId,
      recoveryPublicKey: recoveryAuth.publicKey,
    }),
  );
  accounts.setRecoveryPublicKey.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/account/recovery-key/verify",
        {
          recoveryPublicKey: recoveryAuth.publicKey,
          deviceProof: regProof.deviceProof,
          recoverySignature: regSig,
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 200, body: { ok: true } });
});

it("recovers a pending device with 2FA (recent passkey + recovery Ed25519) and rejects bad signatures", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);

  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: recoveryAuth.publicKey,
    accessKeyVersion: 1,
  });
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "pending",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  accounts.addPendingChallenge.mockResolvedValueOnce(true);
  const optRes = await result(await call("/devices/recover/options", {}));
  expect(optRes.status).toBe(200);
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
  const recProof = await makeDeviceProof("device-recover", "rec-ch", deviceId, pair);
  const recSig = await signRecoveryChallenge(
    recoveryKey,
    userId,
    deviceRecoveryTranscript({
      challenge: "rec-ch",
      userId,
      deviceId,
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      revokeOtherDevices: true,
    }),
  );
  const badRes = await result(
    await call(
      "/devices/recover/verify",
      {
        deviceProof: recProof.deviceProof,
        recoverySignature: "A".repeat(86),
        revokeOtherDevices: true,
      },
      "POST",
      authHeaders,
    ),
  );
  expect(badRes).toEqual({ status: 400, body: { error: "RECOVERY_KEY_INVALID" } });

  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
  accounts.recoverPendingDevice.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/devices/recover/verify",
        {
          deviceProof: recProof.deviceProof,
          recoverySignature: recSig,
          revokeOtherDevices: true,
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 200, body: { approved: true, revokedOtherDevices: true } });
});

it("enforces complete signed device grants on /api/keys when rotating accessKeyVersion", async () => {
  const dev1 = await generateDeviceKeyPair(deviceId);
  const dev2Id = crypto.randomUUID();
  const dev2 = await generateDeviceKeyPair(dev2Id);
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: dev1.signPublicKey,
    encryptPublicKey: dev1.encryptPublicKey,
    keyFingerprint: dev1.fingerprint,
  });
  accounts.approvedDevicesWithKeys.mockResolvedValue([
    {
      id: deviceId,
      signPublicKey: dev1.signPublicKey,
      encryptPublicKey: dev1.encryptPublicKey,
      keyFingerprint: dev1.fingerprint,
    },
    {
      id: dev2Id,
      signPublicKey: dev2.signPublicKey,
      encryptPublicKey: dev2.encryptPublicKey,
      keyFingerprint: dev2.fingerprint,
    },
  ]);
  const g1 = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: dev1.signPrivateKey,
    approverSignPublicKey: dev1.signPublicKey,
    targetDeviceId: deviceId,
    targetSignPublicKey: dev1.signPublicKey,
    targetEncryptPublicKey: dev1.encryptPublicKey,
    accessKeyVersion: 2,
  });
  const g2 = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: dev1.signPrivateKey,
    approverSignPublicKey: dev1.signPublicKey,
    targetDeviceId: dev2Id,
    targetSignPublicKey: dev2.signPublicKey,
    targetEncryptPublicKey: dev2.encryptPublicKey,
    accessKeyVersion: 2,
  });
  const nextSyncedBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 2,
      recovery: bundle.vaults[0].recovery,
      credentials: [],
    },
  };
  expect(
    (
      await call("/keys", {
        bundle: nextSyncedBundle,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [g1],
      })
    ).status,
  ).toBe(409);
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(
    await result(
      await call("/keys", {
        bundle: nextSyncedBundle,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [g1, g2],
      }),
    ),
  ).toEqual({ status: 200, body: { version: 2 } });
});

it("accepts both bare RegistrationResponseJSON and named wrapper in /auth/passkeys/verify", async () => {
  webauthn.generateRegistrationOptions.mockResolvedValue({
    challenge: "add-ch",
    rp: { name: "Veylo", id: "localhost" },
    user: { id: "u", name: "u", displayName: "u" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  expect(
    registrationOptionsSchema.parse((await result(await call("/auth/passkeys/options", {}))).body)
      .challenge,
  ).toBe("add-ch");

  const bareResponse = {
    id: "cred-bare",
    rawId: "cred-bare",
    type: "public-key",
    response: { attestationObject: "YXR0", clientDataJSON: "Y2Rq" },
    clientExtensionResults: {},
  };
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "add-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValueOnce({
    verified: true,
    registrationInfo: {
      credential: { id: "cred-bare", publicKey: new Uint8Array(4), counter: 0, transports: [] },
      credentialDeviceType: "singleDevice",
      credentialBackedUp: false,
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true);
  expect(
    await result(await call("/auth/passkeys/verify", bareResponse, "POST", authHeaders)),
  ).toEqual({ status: 201, body: { ok: true } });
  expect(webauthn.verifyRegistrationResponse).toHaveBeenLastCalledWith(
    expect.objectContaining({ response: bareResponse }),
  );
  expect(accounts.addPasskey).toHaveBeenLastCalledWith(
    userId,
    expect.objectContaining({ id: "cred-bare", name: "" }),
  );

  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "add-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValueOnce({
    verified: true,
    registrationInfo: {
      credential: { id: "cred-named", publicKey: new Uint8Array(4), counter: 0, transports: [] },
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  });
  accounts.addPasskey.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/auth/passkeys/verify",
        {
          response: { ...bareResponse, id: "cred-named", rawId: "cred-named" },
          passkeyName: "My Key",
        },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 201, body: { ok: true } });
  expect(accounts.addPasskey).toHaveBeenLastCalledWith(
    userId,
    expect.objectContaining({ id: "cred-named", name: "My Key", deviceType: "multiDevice" }),
  );
});

it("rejects forged, replayed, cross-device/user, and unauthorized device key grants at API routes", async () => {
  const approver = await generateDeviceKeyPair(deviceId);
  const pendingId = crypto.randomUUID();
  const pending = await generateDeviceKeyPair(pendingId);
  const otherId = crypto.randomUUID();
  const other = await generateDeviceKeyPair(otherId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);

  accounts.deviceById.mockImplementation(async (_u: string, id: string) => {
    if (id === pendingId)
      return {
        id: pendingId,
        userId,
        status: "pending",
        signPublicKey: pending.signPublicKey,
        encryptPublicKey: pending.encryptPublicKey,
        keyFingerprint: pending.fingerprint,
      };
    if (id === deviceId)
      return {
        id: deviceId,
        userId,
        status: "approved",
        signPublicKey: approver.signPublicKey,
        encryptPublicKey: approver.encryptPublicKey,
        keyFingerprint: approver.fingerprint,
      };
    return undefined;
  });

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
