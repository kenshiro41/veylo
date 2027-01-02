import { vi, expect, it } from "vite-plus/test";
import { deviceRecoveryTranscript, PQ_REVIEW, recoveryRegistrationTranscript } from "@veylo/shared";
import { REAUTH_LIFETIME, randomToken } from "../../../../packages/auth/src/index";
import { vak, recoveryKey } from "./api-device-keys.fixture";
import {
  registerFixtureHooks,
  accounts,
  authLimit,
  notifyRoom,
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
  deriveLegacyRecoveryAuthKeyPair,
  signLegacyRecoveryChallenge,
  signRecoveryChallenge,
  wrapVaultAccessKeyForDevice,
} from "./api.fixture";

vi.mock("@veylo/db", async () => (await import("./api-mocks")).repositories);
vi.mock("@simplewebauthn/server", async () => (await import("./api-mocks")).webauthn);

registerFixtureHooks();

function tamperSignature(signature: string) {
  return `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
}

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
    minDeviceSuite: 1,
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

function mockRecoveryChallenge() {
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
}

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
  const recoveryAuth = await deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId);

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
    minDeviceSuite: 1,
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
  expect(optRes.body).toMatchObject({ minimumSuite: 1, recoverySuite: 1 });
  accounts.consumeChallenge.mockResolvedValueOnce({
    userId,
    sessionId: session.id,
    deviceId,
    challenge: "rec-ch",
  });
  const recProof = await makeDeviceProof("device-recover", "rec-ch", deviceId, pair);
  const recSig = await signLegacyRecoveryChallenge(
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

it.runIf(PQ_REVIEW)(
  "rejects a stored legacy recovery root after the account minimum suite is PQ",
  async () => {
    const pair = await generateDeviceKeyPair(deviceId);
    const recoveryAuth = await deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId);
    await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
    accounts.account.mockResolvedValueOnce({
      id: userId,
      bundle,
      bundleVersion: 1,
      recoveryPublicKey: recoveryAuth.publicKey,
      accessKeyVersion: 1,
      minDeviceSuite: 2,
    });
    accounts.session.mockResolvedValue({
      session: { ...session, reauthAt: Date.now() },
      device: { id: deviceId, status: "pending" },
    });
    accounts.addPendingChallenge.mockResolvedValueOnce(true);
    expect(await result(await call("/devices/recover/options", {}))).toMatchObject({
      status: 200,
      body: { minimumSuite: 2, recoverySuite: 2 },
    });
    accounts.account.mockResolvedValueOnce({
      id: userId,
      bundle,
      bundleVersion: 1,
      recoveryPublicKey: recoveryAuth.publicKey,
      accessKeyVersion: 1,
      minDeviceSuite: 2,
    });
    mockRecoveryChallenge();
    const proof = await makeDeviceProof("device-recover", "rec-ch", deviceId, pair);
    const legacy = await signLegacyRecoveryChallenge(
      recoveryKey,
      userId,
      deviceRecoveryTranscript({
        challenge: "rec-ch",
        userId,
        deviceId,
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
        revokeOtherDevices: false,
      }),
    );
    expect(
      await result(
        await call(
          "/devices/recover/verify",
          { deviceProof: proof.deviceProof, recoverySignature: legacy },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "RECOVERY_KEY_INVALID" } });
  },
);

it.runIf(PQ_REVIEW)(
  "rejects a legacy signature made with a PQ recovery root after the account minimum suite is PQ",
  async () => {
    const pair = await generateDeviceKeyPair(deviceId);
    const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
    await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
    accounts.account.mockResolvedValueOnce({
      id: userId,
      bundle,
      bundleVersion: 1,
      recoveryPublicKey: recoveryAuth.publicKey,
      accessKeyVersion: 1,
      minDeviceSuite: 2,
    });
    mockRecoveryChallenge();
    const proof = await makeDeviceProof("device-recover", "rec-ch", deviceId, pair);
    const legacy = await signLegacyRecoveryChallenge(
      recoveryKey,
      userId,
      deviceRecoveryTranscript({
        challenge: "rec-ch",
        userId,
        deviceId,
        signPublicKey: pair.signPublicKey,
        encryptPublicKey: pair.encryptPublicKey,
        revokeOtherDevices: false,
      }),
    );
    expect(
      await result(
        await call(
          "/devices/recover/verify",
          { deviceProof: proof.deviceProof, recoverySignature: legacy },
          "POST",
          authHeaders,
        ),
      ),
    ).toStrictEqual({ status: 400, body: { error: "RECOVERY_KEY_INVALID" } });
  },
);

it.runIf(PQ_REVIEW)("uses a registered PQ recovery key for a suite 1 account", async () => {
  const pair = await generateDeviceKeyPair(deviceId);
  const recoveryAuth = await deriveRecoveryAuthKeyPair(recoveryKey, userId);
  await setupPendingRecoveryMocks(pair, recoveryAuth.publicKey);
  accounts.addPendingChallenge.mockResolvedValueOnce(true);
  const options = await result(await call("/devices/recover/options", {}));
  expect(options).toMatchObject({ status: 200, body: { minimumSuite: 1, recoverySuite: 2 } });
  mockRecoveryChallenge();
  const proof = await makeDeviceProof("device-recover", "rec-ch", deviceId, pair);
  const signature = await signRecoveryChallenge(
    recoveryKey,
    userId,
    deviceRecoveryTranscript({
      challenge: "rec-ch",
      userId,
      deviceId,
      signPublicKey: pair.signPublicKey,
      encryptPublicKey: pair.encryptPublicKey,
      revokeOtherDevices: false,
    }),
  );
  accounts.recoverPendingDevice.mockResolvedValueOnce(true);
  expect(
    await result(
      await call(
        "/devices/recover/verify",
        { deviceProof: proof.deviceProof, recoverySignature: signature },
        "POST",
        authHeaders,
      ),
    ),
  ).toStrictEqual({ status: 200, body: { approved: true, revokedOtherDevices: false } });
});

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
    {
      ...validRecoveryGrant,
      signature: tamperSignature(validRecoveryGrant.signature),
    },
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
