import * as v from "valibot";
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
  approvalRegistrationChallenge,
  approvalCancellationChallenge,
  approvalLifetimeMs,
  oobApprovalOptionsSchema,
  deviceRecoveryTranscript,
  formatVerificationCode,
  loginOptionsResponseSchema,
  recoveryRegistrationTranscript,
  registrationOptionsSchema,
} from "@veylo/shared";
import { REAUTH_LIFETIME, randomToken } from "../../../../packages/auth/src/index";
import { assertDeviceProof } from "../devices/device-proof";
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
  cookies,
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

registerFixtureHooks();

const vak = new Uint8Array(32).fill(7);
const recoveryKey = randomToken();

function signedSelfGrant(
  pair: Awaited<ReturnType<typeof generateDeviceKeyPair>>,
  accessKeyVersion = 1,
) {
  return wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: pair.deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: pair.deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion,
  });
}

it("accepts a signed device proof only for its expected device ID", async () => {
  const { deviceProof } = await makeDeviceProof("reauth", "challenge", deviceId);
  const context = { purpose: "reauth" as const, challenge: "challenge" };
  await expect(
    assertDeviceProof(deviceProof, { ...context, expectedDeviceId: deviceId }),
  ).resolves.toMatchObject({
    signPublicKey: deviceProof.signPublicKey,
    encryptPublicKey: deviceProof.encryptPublicKey,
  });
  await expect(
    assertDeviceProof(deviceProof, { ...context, expectedDeviceId: crypto.randomUUID() }),
  ).rejects.toMatchObject({ status: 403, message: "DEVICE_KEY_MISMATCH" });
});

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
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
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
  expect(v.parse(v.partial(loginOptionsResponseSchema.pipe[1]), freshOpts.body).deviceId).not.toBe(
    deviceId,
  );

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
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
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
  expect(accounts.rotateSession.mock.calls[0][0]).toMatchObject({
    enroll: true,
    keys: {
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      keyFingerprint: pair.fingerprint,
    },
  });
  expect(accounts.rotateSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      newCounter: 2,
      keys: expect.objectContaining({
        signPublicKey: deviceProof.signPublicKey,
        encryptPublicKey: deviceProof.encryptPublicKey,
      }) as unknown,
    }) as unknown,
  );
});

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
  ).toStrictEqual({ status: 200, body: { ok: true } });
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
  expect(badRes).toStrictEqual({ status: 400, body: { error: "RECOVERY_KEY_INVALID" } });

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
  ).toStrictEqual({ status: 200, body: { approved: true, revokedOtherDevices: true } });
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
  const g1 = await signedSelfGrant(dev1, 2);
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
  const rotate = (grants: (typeof g1)[]) =>
    call("/keys", { bundle: nextSyncedBundle, baseVersion: 1, nextAccessKeyVersion: 2, grants });
  const current = {
    ...nextSyncedBundle,
    passkeyAccess: { ...nextSyncedBundle.passkeyAccess, keyVersion: 1 },
  };
  accounts.account.mockResolvedValue({
    id: userId,
    bundle: current,
    bundleVersion: 1,
    accessKeyVersion: 1,
  });
  const vault = current.vaults[0];
  expect(
    await result(
      await call("/keys", {
        bundle: { ...current, vaults: [{ ...vault, keyVersion: 2, previous: [vault] }] },
        baseVersion: 1,
      }),
    ),
  ).toStrictEqual({ status: 400, body: { error: "VAULT_IDENTITY_MISMATCH" } });
  accounts.deviceById.mockResolvedValueOnce(null);
  expect(await result(await rotate([g1]))).toStrictEqual({
    status: 403,
    body: { error: "DEVICE_KEY_MISMATCH" },
  });
  expect(await result(await rotate([g1]))).toStrictEqual({
    status: 409,
    body: { error: "KEY_CONFLICT" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await rotate([g1, g2]))).toStrictEqual({ status: 200, body: { version: 2 } });
});

it("accepts both bare RegistrationResponseJSON and named wrapper in /auth/passkeys/verify", async () => {
  webauthn.generateRegistrationOptions.mockResolvedValue({
    challenge: "add-ch",
    rp: { name: "Veylo", id: "localhost" },
    user: { id: "u", name: "u", displayName: "u" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  });
  expect(
    v.parse(
      registrationOptionsSchema,
      (
        await result(
          await call("/auth/passkeys/options", {
            expectedUserId: userId,
            expectedEncryptedDisplayName: null,
          }),
        )
      ).body,
    ).challenge,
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
  ).toStrictEqual({ status: 201, body: { ok: true } });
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
  ).toStrictEqual({ status: 201, body: { ok: true } });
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

const keyMismatch = { status: 403, body: { error: "DEVICE_KEY_MISMATCH" } };
const approvalConflict = { status: 409, body: { error: "DEVICE_APPROVAL_CONFLICT" } };

it.for([
  { status: "approved", insert: accounts.addChallenge, unused: accounts.addPendingChallenge },
  { status: "pending", insert: accounts.addPendingChallenge, unused: accounts.addChallenge },
])(
  "issues a session-bound OOB challenge for a $status device",
  async ({ status, insert, unused }) => {
    const previousRequestId = randomToken();
    accounts.session.mockResolvedValueOnce({ session, device: { id: deviceId, status } });
    accounts.currentApprovalRequestId.mockResolvedValueOnce(previousRequestId);
    accounts.addPendingChallenge.mockResolvedValueOnce(true);
    const response = await result(await call("/devices/approval/options", {}));
    expect(response.status).toBe(200);
    const options = v.parse(oobApprovalOptionsSchema, response.body);
    expect(options).toMatchObject({ deviceId, previousRequestId });
    expect(cookies()).toMatch(/veylo_challenge=[^;]+;/);
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({
        purpose: "device-approval-request",
        userId,
        sessionId: session.id,
        deviceId,
        challenge: options.challenge,
      }),
    );
    expect(unused).not.toHaveBeenCalled();
  },
);

it("binds OOB registration and cancellation to the session, device keys and signed request", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const other = await generateDeviceKeyPair(deviceId);
  const requestId = randomToken();
  const issuedAt = Date.now();
  const request = {
    version: 2 as const,
    method: "oob" as const,
    requestId,
    userId,
    targetDeviceId: deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    targetFingerprint: pair.fingerprint,
    issuedAt,
    expiresAt: issuedAt + approvalLifetimeMs,
  };
  const challenge = { userId, sessionId: session.id, deviceId, challenge: randomToken() };
  accounts.consumeChallenge.mockResolvedValue(challenge);
  accounts.session.mockResolvedValue({
    session,
    device: {
      id: deviceId,
      status: "pending",
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      keyFingerprint: pair.fingerprint,
    },
  });
  const sign = async (message: string) =>
    (await makeDeviceProof("device-approval-request", message, deviceId, pair)).deviceProof;
  const register = async (target = request) => {
    const registration = { previousRequestId: null, request: target, requestMac: randomToken() };
    const deviceProof = await sign(
      approvalRegistrationChallenge(challenge.challenge, registration),
    );
    return result(
      await call(
        "/devices/approval/register",
        { ...registration, deviceProof },
        "POST",
        authHeaders,
      ),
    );
  };
  const cancel = async (signedId = requestId) => {
    const deviceProof = await sign(approvalCancellationChallenge(challenge.challenge, signedId));
    return result(
      await call("/devices/approval/cancel", { requestId, deviceProof }, "POST", authHeaders),
    );
  };
  for (const field of ["userId", "sessionId", "deviceId"]) {
    accounts.consumeChallenge.mockResolvedValueOnce({ ...challenge, [field]: crypto.randomUUID() });
    expect(await register()).toStrictEqual(keyMismatch);
  }
  accounts.session.mockResolvedValueOnce({ session, device: { id: deviceId, status: "pending" } });
  expect(await register()).toStrictEqual(keyMismatch);
  for (const mismatch of [
    { targetFingerprint: other.fingerprint },
    { targetSignPublicKey: other.signPublicKey },
    { targetEncryptPublicKey: other.encryptPublicKey },
  ]) {
    expect(await register({ ...request, ...mismatch })).toStrictEqual(keyMismatch);
  }
  accounts.consumeChallenge.mockResolvedValueOnce({ ...challenge, sessionId: crypto.randomUUID() });
  expect(await cancel()).toStrictEqual(keyMismatch);
  expect(await cancel(randomToken())).toStrictEqual(keyMismatch);
  expect(accounts.registerApprovalRequest).not.toHaveBeenCalled();
  expect(accounts.cancelApprovalRequest).not.toHaveBeenCalled();
  accounts.registerApprovalRequest.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  accounts.cancelApprovalRequest.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  const ok = { status: 200, body: { ok: true } };
  expect(await register()).toStrictEqual(ok);
  expect(await register()).toStrictEqual(approvalConflict);
  expect(await cancel()).toStrictEqual(ok);
  expect(await cancel()).toStrictEqual(approvalConflict);
});

it("scopes OOB reads to the signed-in user and receipts to the requesting session", async () => {
  const requestId = randomToken();
  const path = `/devices/approval/${requestId}`;
  const record = { requestMac: randomToken() };
  const receipt = { confirmationMac: randomToken() };
  for (const suffix of ["", "/receipt"]) {
    expect((await call(`/devices/approval/not-bytes${suffix}`)).status).toBe(400);
  }
  expect(accounts.approvalRequest).not.toHaveBeenCalled();
  expect(accounts.approvalReceipt).not.toHaveBeenCalled();
  accounts.approvalRequest.mockResolvedValueOnce(null).mockResolvedValueOnce(record);
  accounts.approvalReceipt
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ receipt: null })
    .mockResolvedValueOnce({ receipt });
  expect((await call(path)).status).toBe(404);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect(await result(await call(path))).toStrictEqual({ status: 200, body: record });
  expect(await result(await call(path + "/receipt"))).toStrictEqual({ status: 200, body: receipt });
  const other = {
    ...session,
    userId: crypto.randomUUID(),
    id: randomToken(),
    deviceId: crypto.randomUUID(),
  };
  accounts.session.mockResolvedValue({
    session: other,
    device: { id: other.deviceId, status: "approved" },
  });
  expect((await call(path)).status).toBe(404);
  expect(accounts.approvalRequest).toHaveBeenLastCalledWith(other.userId, requestId);
  expect((await call(path + "/receipt")).status).toBe(404);
  expect(accounts.approvalReceipt).toHaveBeenLastCalledWith(other, requestId);
});

it("renews only enrolled approved peers and notifies only after an OOB commit", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const targetId = crypto.randomUUID();
  const target = await generateDeviceKeyPair(targetId);
  accounts.deviceById.mockImplementation(
    mockDevicesById([
      {
        id: targetId,
        userId,
        status: "approved",
        signPublicKey: target.signPublicKey,
        encryptPublicKey: target.encryptPublicKey,
        keyFingerprint: target.fingerprint,
      },
      {
        id: deviceId,
        userId,
        status: "approved",
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
        keyFingerprint: pair.fingerprint,
      },
    ]),
  );
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: targetId,
    targetSignPublicKey: target.signPublicKey,
    targetEncryptPublicKey: target.encryptPublicKey,
    accessKeyVersion: 1,
  });
  const oob = {
    requestId: randomToken(),
    confirmationMac: randomToken(),
    approverEncryptPublicKey: pair.encryptPublicKey,
    bundleVersion: 1,
  };
  const body = {
    targetKeyFingerprint: target.fingerprint,
    expectedAccessKeyVersion: 1,
    renewApproval: true,
    grant,
    oob,
  };
  const renew = async (input = body, id = targetId) =>
    result(await call(`/devices/${id}/approve`, input));
  expect(await renew(body, deviceId)).toStrictEqual(approvalConflict);
  accounts.deviceById.mockResolvedValueOnce({ id: targetId, status: "pending" });
  expect(await renew()).toStrictEqual(approvalConflict);
  expect(await renew({ ...body, targetKeyFingerprint: pair.fingerprint })).toStrictEqual(
    keyMismatch,
  );
  expect(await renew({ ...body, expectedAccessKeyVersion: 2 })).toStrictEqual(approvalConflict);
  for (const field of ["signPublicKey", "encryptPublicKey", "keyFingerprint"]) {
    accounts.deviceById.mockResolvedValueOnce({
      id: targetId,
      status: "approved",
      signPublicKey: target.signPublicKey,
      encryptPublicKey: target.encryptPublicKey,
      keyFingerprint: target.fingerprint,
      [field]: null,
    });
    expect(await renew()).toStrictEqual(keyMismatch);
  }
  expect(accounts.approveDevice).not.toHaveBeenCalled();
  accounts.approveDevice.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await renew()).toStrictEqual(approvalConflict);
  expect(notifyRoom).not.toHaveBeenCalled();
  expect(await renew()).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.approveDevice).toHaveBeenLastCalledWith(
    userId,
    targetId,
    expect.objectContaining({ renewApproval: true, oob, grant, expectedAccessKeyVersion: 1 }),
  );
  expect(notifyRoom).toHaveBeenCalledTimes(1);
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

  notifyRoom.mockResolvedValueOnce(new Response(null, { status: 204 }));
  const approvedUpgrade = await call("/devices/socket", undefined, "GET", { Upgrade: "websocket" });
  expect(approvedUpgrade.status).toBe(204);
  const approvedRequest = notifyRoom.mock.calls[1][0];
  expect(approvedRequest.headers.get("X-Veylo-Device-Role")).toBe("approved");
  expect(approvedRequest.headers.get("X-Veylo-Device")).toBe(deviceId);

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
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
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
  expect(await missingAcctLogin.json()).toStrictEqual({
    userId,
    deviceId: missingAcctPendingId,
    deviceName: "New Browser",
    approved: false,
    rpId: "localhost",
    encryptedDisplayName: null,
  });

  // Reject and revoke notify device room
  notifyRoom.mockClear();
  accounts.rejectDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/reject`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
    userId,
    event: "rejected",
    targetDeviceId: pendingId,
  });

  notifyRoom.mockClear();
  accounts.changeDevice.mockResolvedValueOnce(true);
  expect((await call(`/devices/${pendingId}/revoke`, {})).status).toBe(200);
  expect(await notifyRoom.mock.calls[0][0].json()).toStrictEqual({
    userId,
    event: "revoked",
    targetDeviceId: pendingId,
  });
});

it("rejects unverified recoveryPublicKey, extra injected vaults, and invalid previous keyVersions on /keys and registration", async () => {
  const recoveryPublicKey = "R".repeat(43);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: 1,
  });
  // Rejects recoveryPublicKey on POST /api/keys whether recoveryPublicKey is unset or already set
  expect((await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey })).status).toBe(400);
  accounts.account.mockResolvedValue({
    id: userId,
    bundle,
    bundleVersion: 1,
    recoveryPublicKey,
    accessKeyVersion: 1,
  });
  expect(
    (await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey: "S".repeat(43) })).status,
  ).toBe(400);
  expect((await call("/keys", { bundle, baseVersion: 1, recoveryPublicKey })).status).toBe(400);

  // Rejects extra injected vault ID on POST /api/keys
  const injectedVaultBundle = {
    ...bundle,
    vaults: [
      bundle.vaults[0],
      { ...bundle.vaults[0], id: crypto.randomUUID(), kind: "passwords" as const },
    ],
  };
  expect(
    await result(await call("/keys", { bundle: injectedVaultBundle, baseVersion: 1 })),
  ).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });

  // Rejects duplicate or out-of-range previous keyVersion on POST /api/keys
  const sameVersionPreviousBundle = {
    ...bundle,
    vaults: [
      {
        ...bundle.vaults[0],
        previous: [
          {
            keyVersion: bundle.vaults[0].keyVersion,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
        ],
      },
    ],
  };
  expect((await call("/keys", { bundle: sameVersionPreviousBundle, baseVersion: 1 })).status).toBe(
    400,
  );
  const duplicatePreviousBundle = {
    ...bundle,
    vaults: [
      {
        ...bundle.vaults[0],
        keyVersion: 2,
        previous: [
          {
            keyVersion: 1,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
          {
            keyVersion: 1,
            master: bundle.vaults[0].master,
            recovery: bundle.vaults[0].recovery,
          },
        ],
      },
    ],
  };
  expect((await call("/keys", { bundle: duplicatePreviousBundle, baseVersion: 1 })).status).toBe(
    400,
  );
  expect(accounts.updateKeys).not.toHaveBeenCalled();

  // Normal update without recoveryPublicKey succeeds
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await call("/keys", { bundle, baseVersion: 1 }))).toStrictEqual({
    status: 200,
    body: { version: 2 },
  });

  // Rejects invalid previous keyVersion during registration
  const { pair, deviceProof } = await makeDeviceProof("register", "reg-prev-ch");
  const deviceGrant = await signedSelfGrant(pair);
  accounts.consumeChallenge.mockResolvedValueOnce({
    challenge: "reg-prev-ch",
    purpose: "register",
    userId: null,
    sessionId: null,
    deviceId,
    expiresAt: Date.now() + 60_000,
  });
  const invalidRegBundle = {
    ...sameVersionPreviousBundle,
    kdf: null,
    passkeyAccess: { v: 1 as const, recovery: bundle.vaults[0].recovery, credentials: [] },
  };
  expect(
    (
      await call("/auth/register/verify", {
        response: {},
        bundle: invalidRegBundle,
        deviceProof,
        recoveryPublicKey,
        deviceGrant,
      })
    ).status,
  ).toBe(400);
  expect(accounts.register).not.toHaveBeenCalled();
});

it("accepts same-version device grants on a VAK bundle with an implicit version of 1", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const grant = await signedSelfGrant(pair);
  const update = { baseVersion: 1, grants: [grant] };
  expect(await result(await call("/keys", { ...update, bundle }))).toStrictEqual({
    status: 400,
    body: { error: "VAULT_IDENTITY_MISMATCH" },
  });
  expect(accounts.updateKeys).not.toHaveBeenCalled();
  const syncedBundle = {
    ...bundle,
    kdf: null,
    passkeyAccess: { v: 1, recovery: bundle.vaults[0].recovery, credentials: [] },
  };
  accounts.account.mockResolvedValueOnce({
    id: userId,
    bundle: syncedBundle,
    bundleVersion: 1,
    recoveryPublicKey: null,
    accessKeyVersion: null,
  });
  const device = {
    id: deviceId,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
  accounts.deviceById.mockResolvedValueOnce({ ...device, userId, status: "approved" });
  accounts.approvedDevicesWithKeys.mockResolvedValueOnce([device]);
  accounts.updateKeys.mockResolvedValueOnce({ bundleVersion: 2 });
  expect(await result(await call("/keys", { ...update, bundle: syncedBundle }))).toStrictEqual({
    status: 200,
    body: { version: 2 },
  });
});

it("registers a synced account only with a recovery public key and a valid self-grant", async () => {
  const { pair, deviceProof } = await makeDeviceProof("register", "reg-ch");
  const deviceGrant = await signedSelfGrant(pair);
  const recoveryPublicKey = "R".repeat(43);
  const registration = {
    response: {},
    bundle: {
      ...bundle,
      kdf: null,
      passkeyAccess: { v: 1, keyVersion: 1, recovery: bundle.vaults[0].recovery, credentials: [] },
    },
    deviceProof,
  };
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
  const register = (fields: object) =>
    call("/auth/register/verify", { ...registration, ...fields }, "POST", {
      Cookie: "veylo_challenge=x",
    });
  expect((await register({ bundle, recoveryPublicKey, deviceGrant })).status).toBe(400);
  expect((await register({ deviceGrant })).status).toBe(400);
  expect((await register({ recoveryPublicKey })).status).toBe(400);
  expect(
    await result(
      await register({
        recoveryPublicKey,
        deviceGrant: { ...deviceGrant, signature: "A".repeat(86) },
      }),
    ),
  ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
  expect(accounts.register).not.toHaveBeenCalled();
  expect(await result(await register({ deviceGrant, recoveryPublicKey }))).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(accounts.register).toHaveBeenCalledWith(
    expect.objectContaining({ deviceGrant, recoveryPublicKey }),
  );
});

it("offers legacy key enrollment only when the login cookie matches the requested account", async () => {
  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "opt-ch" });
  accounts.deviceByTokenHash.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: crypto.randomUUID() },
        "POST",
        authHeaders,
      ),
    ),
  ).toMatchObject({
    status: 200,
    body: { newDevice: true, enrollDeviceKey: false },
  });
  expect(
    await result(
      await call("/auth/login/options", { expectedUserId: userId }, "POST", authHeaders),
    ),
  ).toMatchObject({
    status: 200,
    body: { deviceId, newDevice: false, enrollDeviceKey: true },
  });
});

it.for([
  {
    status: "revoked",
    deviceRecord: () => ({ id: deviceId, userId, status: "revoked" }),
    responseStatus: 401,
    error: "DEVICE_REVOKED",
  },
  {
    status: "rejected",
    deviceRecord: () => ({ id: deviceId, userId, status: "rejected" }),
    responseStatus: 401,
    error: "SESSION_EXPIRED",
  },
  {
    status: "missing",
    deviceRecord: () => null,
    responseStatus: 401,
    error: "SESSION_EXPIRED",
  },
  {
    status: "pending",
    deviceRecord: () => ({ id: deviceId, userId, status: "pending" }),
    responseStatus: 403,
    error: "DEVICE_APPROVAL_REQUIRED",
  },
])(
  "rejects reauthentication for device status $status",
  async ({ deviceRecord, responseStatus, error }) => {
    authentication();
    const { deviceProof } = await makeDeviceProof("reauth", "challenge");
    accounts.deviceById.mockResolvedValueOnce(deviceRecord());
    expect(
      await result(
        await call(
          "/auth/reauth/verify",
          { response: authResponse, deviceProof },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: responseStatus, body: { error } });
    expect(accounts.advanceCounter).not.toHaveBeenCalled();
    expect(accounts.rotateSession).not.toHaveBeenCalled();
  },
);

it("reauthenticates an enrolled device only after the credential counter advances", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("reauth", "challenge");
  accounts.deviceById.mockResolvedValue({
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  const reauth = () =>
    call("/auth/reauth/verify", { response: authResponse, deviceProof }, "POST", authHeaders);
  accounts.rotateSession.mockResolvedValueOnce(false);
  expect(await result(await reauth())).toStrictEqual({
    status: 409,
    body: { error: "AUTH_RETRY" },
  });
  expect(cookies()).not.toContain("veylo_session=");
  expect(await result(await reauth())).toStrictEqual({ status: 200, body: { ok: true } });
  expect(accounts.rotateSession).toHaveBeenCalledWith(
    expect.objectContaining({
      userId,
      deviceId,
      newCounter: 2,
      keys: expect.objectContaining({
        signPublicKey: deviceProof.signPublicKey,
        encryptPublicKey: deviceProof.encryptPublicKey,
      }) as unknown,
    }) as unknown,
  );
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();
});

it("reuses an enrolled login device only with a cookie for the same account", async () => {
  authentication();
  const { pair, deviceProof } = await makeDeviceProof("login", "challenge");
  const device = {
    id: deviceId,
    userId,
    status: "approved",
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  };
  const login = () =>
    call("/auth/login/verify", { response: authResponse, deviceProof }, "POST", {
      Cookie: "veylo_challenge=x; veylo_device=tok",
    });
  accounts.deviceByTokenHash.mockResolvedValueOnce({ ...device, userId: crypto.randomUUID() });
  expect(await result(await login())).toStrictEqual({
    status: 409,
    body: { error: "DEVICE_SWITCH_RETRY" },
  });
  expect(accounts.advanceCounter).not.toHaveBeenCalled();
  accounts.deviceByTokenHash.mockResolvedValueOnce(device);
  expect(await result(await login())).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(accounts.enrollDeviceKey).not.toHaveBeenCalled();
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
  expect(await result(await call("/devices/recover/options", {}))).toStrictEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() - REAUTH_LIFETIME - 1000 },
    device: { id: deviceId, status: "pending" },
  });
  expect(
    await result(await call("/devices/recover/verify", validBody, "POST", authHeaders)),
  ).toStrictEqual({
    status: 403,
    body: { error: "REAUTH_REQUIRED" },
  });
  expect(accounts.consumeChallenge).not.toHaveBeenCalled();

  // 2. Already-approved device rejected with 409
  accounts.session.mockResolvedValueOnce({
    session: { ...session, reauthAt: Date.now() },
    device: { id: deviceId, status: "approved" },
  });
  expect(await result(await call("/devices/recover/options", {}))).toStrictEqual({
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
  ).toStrictEqual({
    status: 409,
    body: { error: "DEVICE_APPROVAL_CONFLICT" },
  });

  // 3. Missing cookie and expired/replayed challenge rejected
  expect(await result(await call("/devices/recover/verify", validBody))).toStrictEqual({
    status: 400,
    body: { error: "CHALLENGE_MISSING" },
  });
  accounts.consumeChallenge.mockResolvedValueOnce(undefined);
  expect(
    await result(await call("/devices/recover/verify", validBody, "POST", authHeaders)),
  ).toStrictEqual({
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
    ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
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
    ).toStrictEqual({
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
    ).toStrictEqual({ status: 403, body: { error: "DEVICE_KEY_MISMATCH" } });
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
  ).toStrictEqual({ status: 409, body: { error: "DEVICE_APPROVAL_CONFLICT" } });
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
  ).toStrictEqual({ status: 200, body: { approved: true, revokedOtherDevices: true } });
  expect(accounts.recoverPendingDevice).toHaveBeenLastCalledWith(
    userId,
    deviceId,
    expect.objectContaining({ grant: validRecoveryGrant, revokeOtherDevices: true }),
  );
});

it("supports multi-account veylo_device cookies across unscoped login, promotion, pruning, and active revocation checks", async () => {
  const { tokenHash } = await import("@veylo/auth");
  const userB = crypto.randomUUID();
  const deviceB = crypto.randomUUID();
  const [pairA, pairB] = await Promise.all([
    generateDeviceKeyPair(deviceId),
    generateDeviceKeyPair(deviceB),
  ]);
  const tokA = "tokAccountA1234567890";
  const tokB = "tokAccountB1234567890";
  const [hashA, hashB] = await Promise.all([tokenHash(tokA), tokenHash(tokB)]);
  const rowA = {
    id: deviceId,
    userId,
    tokenHash: hashA,
    status: "approved",
    signPublicKey: pairA.signPublicKey,
    encryptPublicKey: pairA.encryptPublicKey,
    keyFingerprint: pairA.fingerprint,
  };
  const rowB = {
    id: deviceB,
    userId: userB,
    tokenHash: hashB,
    status: "approved",
    signPublicKey: pairB.signPublicKey,
    encryptPublicKey: pairB.encryptPublicKey,
    keyFingerprint: pairB.fingerprint,
  };

  webauthn.generateAuthenticationOptions.mockResolvedValue({ challenge: "c-unscoped" });
  accounts.devicesByTokenHashes.mockResolvedValue([rowB, rowA]);
  const optsRes = await result(
    await call("/auth/login/options", { knownDeviceId: null }, "POST", {
      Cookie: `veylo_device=${tokB}.${tokA}`,
    }),
  );
  expect(optsRes.status).toBe(200);
  expect(optsRes.body).toMatchObject({ newDevice: true });

  authentication();
  accounts.consumeChallenge.mockResolvedValue({
    userId: null,
    sessionId: null,
    deviceId: crypto.randomUUID(),
    challenge: "challenge",
  });
  const proofA = await makeDeviceProof("login", "challenge", deviceId, pairA);
  const resReuse = await call(
    "/auth/login/verify",
    { response: authResponse, deviceProof: proofA.deviceProof },
    "POST",
    { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
  );
  expect(await result(resReuse.clone())).toStrictEqual({
    status: 200,
    body: { userId, deviceId, approved: true, rpId: "localhost", encryptedDisplayName: null },
  });
  expect(cookies()).toContain(`veylo_device=${tokA}.${tokB}`);

  // Foreign deviceProof.deviceId in cookie triggers DEVICE_SWITCH_RETRY without wiping tokens.
  const proofForeign = await makeDeviceProof("login", "challenge", deviceB, pairB);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: proofForeign.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "DEVICE_SWITCH_RETRY" } });

  // Revoked token for current user prunes only that user and preserves tokB.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB, { ...rowA, status: "revoked" }]);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: proofA.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });
  expect(cookies()).toContain(`veylo_device=${tokB};`);

  // Unknown deviceProof.deviceId != ch.deviceId checks signature then returns AUTH_RETRY.
  const orphanId = crypto.randomUUID();
  const orphanPair = await generateDeviceKeyPair(orphanId);
  const orphanProof = await makeDeviceProof("login", "challenge", orphanId, orphanPair);
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB]);
  expect(
    await result(
      await call(
        "/auth/login/verify",
        { response: authResponse, deviceProof: orphanProof.deviceProof },
        "POST",
        { Cookie: `veylo_challenge=x; veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toStrictEqual({ status: 409, body: { error: "AUTH_RETRY" } });

  // Active-only revocation check in session-middleware inspects index 0 of veylo_device.
  accounts.session.mockResolvedValue(undefined);
  accounts.deviceByTokenHash.mockResolvedValueOnce(rowB);
  expect(
    await result(
      await call("/me", undefined, "GET", {
        Cookie: `veylo_session=expired; veylo_device=${tokB}.${tokA}`,
      }),
    ),
  ).toStrictEqual({ status: 401, body: { error: "SESSION_EXPIRED" } });
  expect(accounts.deviceByTokenHash).toHaveBeenLastCalledWith(hashB);

  // login/options multi-token filtering, revoked skipping, foreign skipping, legacy null signPublicKey reuse, knownDeviceId mismatch, and >16 token cap.
  const tokRevoked = randomToken();
  const hashRevoked = await tokenHash(tokRevoked);
  const extraTokens = Array.from({ length: 18 }, () => randomToken());
  accounts.devicesByTokenHashes.mockResolvedValueOnce([
    { ...rowA, tokenHash: hashRevoked, status: "revoked" },
    rowB,
    { ...rowA, id: crypto.randomUUID(), signPublicKey: null },
  ]);
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: userId, knownDeviceId: deviceId },
        "POST",
        {
          Cookie: `veylo_device=bad!tok.${tokRevoked}.${tokRevoked}.${tokB}.${tokA}`,
        },
      ),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: false, enrollDeviceKey: true } });

  // Matching user with non-matching knownDeviceId does not reuse device when signPublicKey is already enrolled.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowA, rowB]);
  expect(
    await result(
      await call("/auth/login/options", { expectedUserId: userId, knownDeviceId: null }, "POST", {
        Cookie: `veylo_device=${tokB}.${tokA}`,
      }),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: true } });

  // Matching user with matching knownDeviceId reuses enrolled device.
  accounts.devicesByTokenHashes.mockResolvedValueOnce([rowB, rowA]);
  expect(
    await result(
      await call(
        "/auth/login/options",
        { expectedUserId: userId, knownDeviceId: deviceId },
        "POST",
        { Cookie: `veylo_device=${tokB}.${tokA}` },
      ),
    ),
  ).toMatchObject({ status: 200, body: { newDevice: false, deviceId, enrollDeviceKey: false } });

  accounts.devicesByTokenHashes.mockResolvedValueOnce([]);
  await call("/auth/login/options", { expectedUserId: userId, knownDeviceId: null }, "POST", {
    Cookie: `veylo_device=${extraTokens.join(".")}`,
  });
  expect(accounts.devicesByTokenHashes).toHaveBeenLastCalledWith(expect.any(Array));
  expect(accounts.devicesByTokenHashes.mock.calls.at(-1)?.[0]).toHaveLength(16);
});

function mockDevicesById<T extends { id: string }>(records: readonly T[]) {
  const byId = new Map(records.map((record) => [record.id, record]));
  return async (_u: string, id: string) => byId.get(id);
}
