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
  authLimit,
  pages,
  notifyRoom,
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
import { REAUTH_LIFETIME, randomToken } from "../../../packages/auth/src/index";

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
  ).toEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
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

  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "approved" },
  });
  expect(await result(await call("/devices/grant/options", {}, "POST", authHeaders))).toEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });

  const { deviceProof } = await makeDeviceProof("device-grant", "claim-ch", deviceId, pair);
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "approved" },
  });
  expect(
    await result(await call("/devices/grant/claim", { deviceProof }, "POST", authHeaders)),
  ).toEqual({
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

it("routes /api/devices/socket upgrades for both approved and pending sessions and notifies device room on state changes", async () => {
  // Reject non-websocket and cross-origin on /api/devices/socket
  expect((await call("/devices/socket")).status).toBe(426);
  expect(
    (
      await call("/devices/socket", undefined, "GET", {
        Origin: "https://evil.example",
        Upgrade: "websocket",
      })
    ).status,
  ).toBe(403);

  // Pending session is allowed on /api/devices/socket with role=pending
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  notifyRoom.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const pendingUpgrade = await call("/devices/socket", undefined, "GET", { Upgrade: "websocket" });
  expect(pendingUpgrade.status).toBe(204);
  expect(pages.idFromName).toHaveBeenCalledWith(`devices:${userId}`);
  const doReq = notifyRoom.mock.calls[0][0];
  expect(doReq.headers.get("X-Veylo-Device-Role")).toBe("pending");
  expect(doReq.headers.get("X-Veylo-Device")).toBe(deviceId);

  // Pending login triggers notification to devices:${userId}
  notifyRoom.mockClear();
  authentication();
  const pendingId = crypto.randomUUID();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: null,
    deviceId: pendingId,
    challenge: "challenge",
  });
  const pendingProof = await makeDeviceProof("login", "challenge", pendingId);
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: "R".repeat(43),
    accessKeyVersion: 1,
  });
  accounts.addDevice.mockResolvedValueOnce({
    id: pendingId,
    userId,
    name: "New Browser",
    status: "pending",
  });
  const loginRes = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: pendingProof.deviceProof },
    "POST",
    { Cookie: "veylo_challenge=x" },
  );
  expect(loginRes.status).toBe(200);
  expect(await loginRes.clone().json()).toMatchObject({
    approved: false,
    hasRecoveryKey: true,
  });
  expect(pages.idFromName).toHaveBeenCalledWith(`devices:${userId}`);
  expect(await notifyRoom.mock.calls[0][0].json()).toEqual({
    userId,
    event: "pending",
    targetDeviceId: pendingId,
  });

  // Pending login tolerates missing account record for hasRecoveryKey
  authentication();
  const missingAcctPendingId = crypto.randomUUID();
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: null,
    deviceId: missingAcctPendingId,
    challenge: "challenge",
  });
  const missingAcctProof = await makeDeviceProof("login", "challenge", missingAcctPendingId);
  accounts.account.mockResolvedValueOnce(undefined);
  accounts.addDevice.mockResolvedValueOnce({
    id: missingAcctPendingId,
    userId,
    name: "New Browser",
    status: "pending",
  });
  const missingAcctLogin = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: missingAcctProof.deviceProof },
    "POST",
    { Cookie: "veylo_challenge=x" },
  );
  expect(missingAcctLogin.status).toBe(200);
  expect(await missingAcctLogin.json()).toEqual({
    userId,
    deviceId: missingAcctPendingId,
    deviceName: "New Browser",
    approved: false,
  });

  // Reject and revoke notify device room
  notifyRoom.mockClear();
  accounts.rejectDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/reject`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toEqual({
    userId,
    event: "rejected",
    targetDeviceId: pendingId,
  });

  notifyRoom.mockClear();
  accounts.changeDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/revoke`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toEqual({
    userId,
    event: "revoked",
    targetDeviceId: pendingId,
  });
});

it("covers remaining account key grant, register grant, login cookie, and reauth device branches", async () => {
  const approver = await generateDeviceKeyPair(deviceId);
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
  const selfGrantV2 = await wrapVaultAccessKeyForDevice({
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

  // Missing approver device key during grant verification -> 403
  accounts.deviceById.mockResolvedValueOnce(undefined);
  expect(
    (
      await call("/keys", {
        bundle: syncedV2,
        baseVersion: 1,
        nextAccessKeyVersion: 2,
        grants: [selfGrantV2],
      })
    ).status,
  ).toBe(403);

  // Recovery public key immutability & no-op preserve when identical
  const recKey = "R".repeat(43);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: recKey,
    accessKeyVersion: 1,
  });
  expect(
    await result(
      await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey: "S".repeat(43) }),
    ),
  ).toEqual({ status: 409, body: { error: "KEY_CONFLICT" } });
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect((await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey: recKey })).status).toBe(
    200,
  );
  expect(accounts.updateKeys).toHaveBeenLastCalledWith(
    userId,
    bundle,
    1,
    expect.objectContaining({ recoveryPublicKey: undefined }),
  );

  // Reject grants on password-only bundle without passkeyAccess -> 400
  expect((await call("/keys", { bundle, baseVersion: 1, grants: [selfGrant] })).status).toBe(400);

  // Allow same-version grants when account accessKeyVersion is null and passkeyAccess omits keyVersion
  const syncedDefaultV1 = {
    ...bundle,
    kdf: null,
    passkeyAccess: { v: 1 as const, recovery: bundle.vaults[0].recovery, credentials: [] },
  };
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle: syncedDefaultV1,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: null,
  });
  accounts.deviceById.mockResolvedValueOnce({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: approver.signPublicKey,
    encryptPublicKey: approver.encryptPublicKey,
    keyFingerprint: approver.fingerprint,
  });
  accounts.approvedDevicesWithKeys.mockResolvedValueOnce([
    {
      id: deviceId,
      signPublicKey: approver.signPublicKey,
      encryptPublicKey: approver.encryptPublicKey,
      keyFingerprint: approver.fingerprint,
    },
  ]);
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(
    (await call("/keys", { bundle: syncedDefaultV1, baseVersion: 1, grants: [selfGrant] })).status,
  ).toBe(200);

  // /auth/register/verify requires synced bundle, recoveryPublicKey, and valid initial deviceGrant
  accounts.consumeChallenge.mockResolvedValue({
    userId,
    sessionId: null,
    deviceId,
    challenge: "reg-ch",
  });
  webauthn.verifyRegistrationResponse.mockResolvedValue({
    verified: true,
    registrationInfo: {
      credential: { id: "c-grant", publicKey: new Uint8Array([1, 2]), counter: 0 },
    },
  });
  const regProof = await makeDeviceProof("register", "reg-ch", deviceId, approver);
  const regBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 1,
      recovery: bundle.vaults[0].recovery,
      credentials: [],
    },
  };
  expect(
    (
      await call(
        "/auth/register/verify",
        {
          response: {},
          bundle,
          deviceProof: regProof.deviceProof,
          recoveryPublicKey: recKey,
          deviceGrant: selfGrant,
        },
        "POST",
        { Cookie: "veylo_challenge=x" },
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "/auth/register/verify",
        {
          response: {},
          bundle: regBundle,
          deviceProof: regProof.deviceProof,
          deviceGrant: selfGrant,
        },
        "POST",
        { Cookie: "veylo_challenge=x" },
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "/auth/register/verify",
        {
          response: {},
          bundle: regBundle,
          deviceProof: regProof.deviceProof,
          recoveryPublicKey: recKey,
        },
        "POST",
        { Cookie: "veylo_challenge=x" },
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "/auth/register/verify",
        {
          response: {},
          bundle: regBundle,
          deviceProof: regProof.deviceProof,
          recoveryPublicKey: recKey,
          deviceGrant: { ...selfGrant, signature: "A".repeat(86) },
        },
        "POST",
        { Cookie: "veylo_challenge=x" },
      )
    ).status,
  ).toBe(403);
  expect(
    (
      await call(
        "/auth/register/verify",
        {
          response: {},
          bundle: regBundle,
          deviceProof: regProof.deviceProof,
          recoveryPublicKey: recKey,
          deviceGrant: selfGrant,
        },
        "POST",
        { Cookie: "veylo_challenge=x" },
      )
    ).status,
  ).toBe(200);
  expect(accounts.register).toHaveBeenCalledWith(
    expect.objectContaining({ deviceGrant: selfGrant, recoveryPublicKey: recKey }),
  );

  // /auth/login/options reuses legacy cookie device for matching account, not mismatched one
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "opt-ch" });
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  const otherAcctOpts = await result(
    await call("/auth/login/options", { expectedUserId: crypto.randomUUID() }, "POST", {
      Cookie: "veylo_device=tok",
    }),
  );
  expect(otherAcctOpts).toMatchObject({
    status: 200,
    body: { newDevice: true, enrollDeviceKey: false },
  });
  const sameAcctOpts = await result(
    await call("/auth/login/options", { expectedUserId: userId }, "POST", {
      Cookie: "veylo_device=tok",
    }),
  );
  expect(sameAcctOpts).toMatchObject({
    status: 200,
    body: { deviceId, newDevice: false, enrollDeviceKey: true },
  });

  // /auth/reauth/verify status & counter guards
  const reauthProof = await makeDeviceProof("reauth", "challenge", deviceId, approver);
  authentication();
  accounts.deviceById.mockResolvedValueOnce({ id: deviceId, userId, status: "revoked" });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: reauthProof.deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 401, body: { error: "DEVICE_REVOKED" } });

  authentication();
  accounts.deviceById.mockResolvedValueOnce({ id: deviceId, userId, status: "pending" });
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: reauthProof.deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 403, body: { error: "DEVICE_APPROVAL_REQUIRED" } });

  const enrolledDevice = {
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: approver.signPublicKey,
    encryptPublicKey: approver.encryptPublicKey,
    keyFingerprint: approver.fingerprint,
  };
  authentication();
  accounts.deviceById.mockResolvedValueOnce(enrolledDevice);
  accounts.advanceCounter.mockResolvedValueOnce(false);
  expect(
    await result(
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: reauthProof.deviceProof },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 409, body: { error: "AUTH_RETRY" } });

  authentication();
  accounts.deviceById.mockResolvedValueOnce(enrolledDevice);
  accounts.enrollDeviceKey.mockClear();
  expect(
    (
      await call(
        "/auth/reauth/verify",
        { response: authResponse, deviceProof: reauthProof.deviceProof },
        "POST",
        authHeaders,
      )
    ).status,
  ).toBe(200);
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();

  // /auth/login/verify rejects cross-account device cookie and skips enroll for enrolled cookie device
  const loginProof = await makeDeviceProof("login", "challenge", deviceId, approver);
  authentication();
  accounts.deviceByTokenHash.mockResolvedValueOnce({
    ...enrolledDevice,
    userId: crypto.randomUUID(),
  });
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: loginProof.deviceProof },
        "POST",
        { Cookie: "veylo_challenge=x; veylo_device=tok" },
      ),
    ),
  ).toEqual({ status: 409, body: { error: "DEVICE_SWITCH_RETRY" } });

  authentication();
  accounts.deviceByTokenHash.mockResolvedValueOnce(enrolledDevice);
  accounts.enrollDeviceKey.mockClear();
  expect(
    (
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: loginProof.deviceProof },
        "POST",
        { Cookie: "veylo_challenge=x; veylo_device=tok" },
      )
    ).status,
  ).toBe(200);
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();
});

it("returns SESSION_EXPIRED on /auth/reauth/verify when the device is rejected or missing", async () => {
  const enrolled = await generateDeviceKeyPair(deviceId);
  const reauthProof = await makeDeviceProof("reauth", "challenge", deviceId, enrolled);
  for (const missingOrRejected of [null, { id: deviceId, userId, status: "rejected" as const }]) {
    authentication();
    accounts.deviceById.mockResolvedValueOnce(missingOrRejected ?? undefined);
    expect(
      await result(
        await call(
          "/auth/reauth/verify",
          { response: authResponse, deviceProof: reauthProof.deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toEqual({ status: 401, body: { error: "SESSION_EXPIRED" } });
  }
});

async function setupPendingRecoveryMocks(
  pair: Awaited<ReturnType<typeof generateDeviceKeyPair>>,
  recoveryPublicKey: string,
) {
  accounts.session.mockResolvedValue({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "pending" },
  });
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey,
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
}

async function buildRecoveryVerifyBody(
  pair: Awaited<ReturnType<typeof generateDeviceKeyPair>>,
  challenge: string,
  revokeOtherDevices: boolean,
  signerUserId = userId,
) {
  const proof = await makeDeviceProof("device-recover", challenge, deviceId, pair);
  const recoverySignature = await signRecoveryChallenge(
    recoveryKey,
    signerUserId,
    deviceRecoveryTranscript({
      challenge,
      userId,
      deviceId,
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      revokeOtherDevices,
    }),
  );
  return { deviceProof: proof.deviceProof, recoverySignature, revokeOtherDevices };
}

it("enforces recent reauth, pending state, challenge binding, and rate limits on device recovery", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
  const validBody = await buildRecoveryVerifyBody(pair, "rec-ch", true);

  // 1. Stale reauth (> 5 min) rejected before consuming challenges
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "pending" },
  });
  expect(await result(await call("/devices/recover/options", {}))).toEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "pending" },
  });
  expect(
    await result(await call("/devices/recover/verify", validBody, "POST", authHeaders)),
  ).toEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();

  // 2. Already-approved device rejected with 409
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  expect(await result(await call("/devices/recover/options", {}))).toEqual({
    status: 409,
    body: { error: "DEVICE_APPROVAL_CONFLICT" },
  });
  accounts.deviceById.mockResolvedValueOnce({ id: deviceId, userId, status: "approved" });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
  expect(
    await result(await call("/devices/recover/verify", validBody, "POST", authHeaders)),
  ).toEqual({
    status: 409,
    body: { error: "DEVICE_APPROVAL_CONFLICT" },
  });

  // 3. Missing cookie and expired/replayed challenge rejected
  expect(await result(await call("/devices/recover/verify", validBody))).toEqual({
    status: 400,
    body: { error: "CHALLENGE_MISSING" },
  });
  accounts.consumeChallenge.mockResolvedValueOnce(undefined);
  expect(
    await result(await call("/devices/recover/verify", validBody, "POST", authHeaders)),
  ).toEqual({
    status: 400,
    body: { error: "CHALLENGE_EXPIRED" },
  });

  // 4. Challenge bound to different user/session/device rejected
  for (const mismatched of [
    { userId: crypto.randomUUID(), sessionId: session.id, deviceId, challenge: "rec-ch" },
    { userId, sessionId: "other-session", deviceId, challenge: "rec-ch" },
    { userId, sessionId: session.id, deviceId: crypto.randomUUID(), challenge: "rec-ch" },
  ]) {
    accounts.consumeChallenge.mockResolvedValueOnce(mismatched);
    expect((await call("/devices/recover/verify", validBody, "POST", authHeaders)).status).toBe(
      400,
    );
  }

  // 5. AUTH_LIMITER exhausted blocks both options and verify
  authLimit.mockResolvedValue({ success: false });
  expect((await call("/devices/recover/options", {})).status).toBe(429);
  expect((await call("/devices/recover/verify", validBody, "POST", authHeaders)).status).toBe(429);
});

function mockRecoveryChallenge() {
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
}

it("rejects tampered proofs, tampered revokeOtherDevices, wrong keys, and cross-user recovery signatures", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const attacker = await generateDeviceKeyPair(deviceId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
  const validBody = await buildRecoveryVerifyBody(pair, "rec-ch", true);

  const badProofs = [
    (await makeDeviceProof("device-recover", "rec-ch", deviceId, attacker)).deviceProof,
    (await makeDeviceProof("login", "rec-ch", deviceId, pair)).deviceProof,
    (await makeDeviceProof("device-recover", "wrong-ch", deviceId, pair)).deviceProof,
    (await makeDeviceProof("device-recover", "rec-ch", crypto.randomUUID())).deviceProof,
  ];
  for (const deviceProof of badProofs) {
    mockRecoveryChallenge();
    expect(
      await result(
        await call("/devices/recover/verify", { ...validBody, deviceProof }, "POST", authHeaders),
      ),
    ).toEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  }

  const signedFalse = await buildRecoveryVerifyBody(pair, "rec-ch", false);
  const wrongKeySig = await signRecoveryChallenge(
    randomToken(),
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
  const crossUserBody = await buildRecoveryVerifyBody(pair, "rec-ch", true, crypto.randomUUID());
  for (const badBody of [
    { ...validBody, revokeOtherDevices: false },
    { ...signedFalse, revokeOtherDevices: true },
    { ...validBody, recoverySignature: wrongKeySig },
    crossUserBody,
  ]) {
    mockRecoveryChallenge();
    expect(
      await result(await call("/devices/recover/verify", badBody, "POST", authHeaders)),
    ).toEqual({
      status: 400,
      body: { error: "RECOVERY_KEY_INVALID" },
    });
  }
});

it("validates optional recovery grants and handles recoverPendingDevice conflicts without notifying", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const otherId = crypto.randomUUID();
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
  const validBody = await buildRecoveryVerifyBody(pair, "rec-ch", true);

  const validRecoveryGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: recoveryAuth.privateKey,
    approverSignPublicKey: recoveryAuth.publicKey,
    approverKind: "recovery",
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const badGrants = [
    { ...validRecoveryGrant, approverKind: "device" as const },
    { ...validRecoveryGrant, accessKeyVersion: 2 },
    { ...validRecoveryGrant, targetDeviceId: otherId },
    { ...validRecoveryGrant, signature: "A".repeat(86) },
    await wrapVaultAccessKeyForDevice({
      vakBytes: vak,
      userId: crypto.randomUUID(),
      approverDeviceId: deviceId,
      approverSignKey: recoveryAuth.privateKey,
      approverSignPublicKey: recoveryAuth.publicKey,
      approverKind: "recovery",
      targetDeviceId: deviceId,
      targetSignPublicKey: pair.signPublicKey,
      targetEncryptPublicKey: pair.encryptPublicKey,
      accessKeyVersion: 1,
    }),
  ];
  for (const grant of badGrants) {
    mockRecoveryChallenge();
    expect(
      await result(
        await call("/devices/recover/verify", { ...validBody, grant }, "POST", authHeaders),
      ),
    ).toEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  }

  mockRecoveryChallenge();
  accounts.recoverPendingDevice.mockResolvedValueOnce(false);
  expect(
    await result(
      await call(
        "/devices/recover/verify",
        { ...validBody, grant: validRecoveryGrant },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 409, body: { error: "DEVICE_APPROVAL_CONFLICT" } });
  expect(notifyRoom).not.toHaveBeenCalled();

  mockRecoveryChallenge();
  accounts.recoverPendingDevice.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/devices/recover/verify",
        { ...validBody, grant: validRecoveryGrant },
        "POST",
        authHeaders,
      ),
    ),
  ).toEqual({ status: 200, body: { approved: true, revokedOtherDevices: true } });
  expect(accounts.recoverPendingDevice).toHaveBeenLastCalledWith(
    userId,
    deviceId,
    expect.objectContaining({ grant: validRecoveryGrant, revokeOtherDevices: true }),
  );
});
