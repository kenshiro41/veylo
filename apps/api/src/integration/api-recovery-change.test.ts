import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import {
  deriveRecoveryPublicKey,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  signRecoveryChallenge,
  unwrapAccessKeyWithRecovery,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { D1AccountRepository } from "@veylo/db";
import { requireValue, recoveryChangeTranscript, deviceRecoveryTranscript } from "@veylo/shared";
import { d1, disposeD1, initD1 } from "../../../../tests/fixtures/d1";
import { call, env, makeDeviceProof, registerFixtureHooks, result } from "./api.fixture";

registerFixtureHooks();
beforeAll(initD1);
afterAll(disposeD1);

it("commits a signed recovery change once and invalidates old and in-flight recoveries", async () => {
  env.DB = d1;
  const recoveryKey = generateRecoveryKey();
  const nextRecoveryKey = generateRecoveryKey();
  const original = await setupSyncedVault(recoveryKey);
  const userId = original.bundle.id;
  const deviceId = crypto.randomUUID();
  const sessionHash = await tokenHash("session-token");
  const db = new D1AccountRepository(d1, sessionHash, 300_000);
  const next = await rotateVaultWithNewAccessKey(original.bundle, original.bundle.vaults[0].id, {
    recoveryKey,
    nextRecoveryKey,
  });
  const recoveryPublicKey = await deriveRecoveryPublicKey(nextRecoveryKey, userId);
  const base = { bundle: next.bundle, baseVersion: 1 };
  const transcript = recoveryChangeTranscript({ ...base, userId, deviceId, recoveryPublicKey });
  const { pair, deviceProof } = await makeDeviceProof("change-recovery", transcript, deviceId);
  const credential = { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] };
  await db.register({
    bundle: original.bundle,
    recoveryPublicKey: original.recoveryPublicKey,
    deviceId,
    deviceHash: crypto.randomUUID(),
    name: "test browser",
    sessionHash,
    credential,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
    expiresAt: Date.now() + 600_000,
  });
  const grant = await wrapVaultAccessKeyForDevice({
    vakBytes: next.vakBytes,
    userId,
    approverDeviceId: deviceId,
    targetDeviceId: deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion: next.accessKeyVersion,
  });
  const recoveryChange = {
    recoveryPublicKey,
    previousSignature: await signRecoveryChallenge(recoveryKey, userId, transcript),
    recoverySignature: await signRecoveryChallenge(nextRecoveryKey, userId, transcript),
    deviceProof,
  };
  const rotation = { ...base, nextAccessKeyVersion: next.accessKeyVersion, grants: [grant] };
  const body = { ...rotation, recoveryChange };
  const start = { expectedUserId: userId };
  const path = "/account/compromise";
  delete env.RECOVERY_MANAGEMENT;
  expect((await call("/keys", body)).status).toBe(404);
  expect((await call(path, start)).status).toBe(404);
  expect((await call(path)).status).toBe(404);
  env.RECOVERY_MANAGEMENT = "review";
  const wrap = {
    workspaceId: crypto.randomUUID(),
    keyVersion: 2,
    recoveryVersion: 2,
    checkpointDigest: "A".repeat(43),
    wrappedKey: { v: 1, iv: "A".repeat(16), data: "B".repeat(64) },
  };
  const withWraps = (...workspaceRecovery: (typeof wrap)[]) =>
    call("/keys", { ...body, recoveryChange: { ...recoveryChange, workspaceRecovery } });
  delete env.WORKSPACE_KEY_DISTRIBUTION;
  expect((await withWraps(wrap)).status).toBe(404);
  env.WORKSPACE_KEY_DISTRIBUTION = "review";
  expect((await withWraps(wrap, wrap)).status).toBe(400);
  expect((await withWraps(wrap)).status).toBe(403);
  expect(await result(await call(path))).toStrictEqual({ status: 200, body: null });
  expect((await call(path, { expectedUserId: crypto.randomUUID() })).status).toBe(400);
  expect((await call(path, start)).status).toBe(200);
  expect((await call("/keys", rotation)).status).toBe(400);
  for (const [change, status] of [
    [{ previousSignature: recoveryChange.recoverySignature }, 400],
    [{ recoverySignature: recoveryChange.previousSignature }, 400],
    [{ deviceProof: { ...deviceProof, signature: grant.signature } }, 403],
    [{ recoveryPublicKey: original.recoveryPublicKey }, 409],
  ] as const) {
    const rejected = await call("/keys", {
      ...body,
      recoveryChange: { ...recoveryChange, ...change },
    });
    expect(rejected.status).toBe(status);
  }
  const tampered = structuredClone(body);
  tampered.bundle.vaults[0].master.iv = "X".repeat(16);
  expect((await call("/keys", tampered)).status).toBe(403);
  expect((await call("/keys", { ...body, grants: [] })).status).toBe(409);
  expect(await db.account(userId)).toMatchObject({
    bundleVersion: 1,
    recoveryPublicKey: original.recoveryPublicKey,
  });
  expect((await result(await call(path))).body).toMatchObject({
    userId,
    requiredRecoveryVersion: 2,
    personalComplete: false,
  });

  const pending = crypto.randomUUID();
  const pendingSession = await tokenHash("pending-session");
  await db.addDevice({
    id: pending,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "pending",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  await db.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: null, encryptPublicKey: null },
      id: pendingSession,
      deviceId: pending,
      userId,
      reauthAt: Date.now(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 600_000,
    },
    credential.id,
    "pending",
  );
  const challengeId = crypto.randomUUID();
  expect(
    await db.addPendingChallenge({
      id: challengeId,
      challenge: crypto.randomUUID(),
      userId,
      sessionId: pendingSession,
      deviceId: pending,
      purpose: "device-recover",
      expiresAt: Date.now() + 60_000,
    }),
  ).toBe(true);

  const responses = await Promise.all([call("/keys", body), call("/keys", body)]);
  expect(responses.map((r) => r.status).toSorted((a, b) => a - b)).toStrictEqual([200, 409]);
  expect(await db.consumeChallenge(challengeId, "device-recover")).toBeUndefined();
  expect(
    await db.recoverPendingDevice(userId, pending, {
      sessionId: pendingSession,
      expectedAccessKeyVersion: 1,
      recentFor: 300_000,
      revokeOtherDevices: true,
    }),
  ).toBe(false);
  expect((await db.deviceById(userId, pending))?.status).toBe("pending");
  const current = await db.account(userId);
  expect(current).toMatchObject({ recoveryPublicKey, bundleVersion: 2, accessKeyVersion: 2 });
  expect((await db.getDeviceGrant(userId, deviceId))?.grant).toStrictEqual(grant);
  expect(await result(await call(path))).toStrictEqual({
    status: 200,
    body: {
      userId,
      requiredRecoveryVersion: 2,
      recoveryVersion: 2,
      personalComplete: true,
      workspaces: [],
    },
  });
  const committed = requireValue(current).bundle;
  await expect(unwrapAccessKeyWithRecovery(committed, recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await unwrapAccessKeyWithRecovery(committed, nextRecoveryKey)).toStrictEqual(
    next.vakBytes,
  );

  const attempt = async (key: string) => {
    const raw = crypto.randomUUID();
    const challenge = crypto.randomUUID();
    await db.addPendingChallenge({
      id: await tokenHash(raw),
      challenge,
      userId,
      sessionId: pendingSession,
      deviceId: pending,
      purpose: "device-recover",
      expiresAt: Date.now() + 60_000,
    });
    const proof = await makeDeviceProof("device-recover", challenge, pending);
    const signature = await signRecoveryChallenge(
      key,
      userId,
      deviceRecoveryTranscript({
        challenge,
        userId,
        deviceId: pending,
        signPublicKey: proof.pair.signPublicKey,
        encryptPublicKey: proof.pair.encryptPublicKey,
        revokeOtherDevices: false,
      }),
    );
    return result(
      await call(
        "/devices/recover/verify",
        {
          deviceProof: proof.deviceProof,
          recoverySignature: signature,
          revokeOtherDevices: false,
        },
        "POST",
        { Cookie: `veylo_challenge=${raw}; veylo_session=pending-session` },
      ),
    );
  };
  expect(await attempt(recoveryKey)).toStrictEqual({
    status: 400,
    body: { error: "RECOVERY_KEY_INVALID" },
  });
  expect(await attempt(nextRecoveryKey)).toStrictEqual({
    status: 200,
    body: { approved: true, revokedOtherDevices: false },
  });
  // The newly recovered device has no self grant yet.
  expect((await result(await call(path))).body).toMatchObject({ personalComplete: false });
  delete env.RECOVERY_MANAGEMENT;
  const revoke = `/devices/${pending}/revoke?compromise=1`;
  expect((await call(revoke, {})).status).toBe(404);
  env.RECOVERY_MANAGEMENT = "review";
  expect((await call(revoke, {})).status).toBe(200);
  expect((await result(await call(path))).body).toMatchObject({
    requiredRecoveryVersion: 3,
    personalComplete: false,
  });
});
