import * as v from "valibot";
import { assert, afterAll, beforeAll, expect, it, vi } from "vite-plus/test";
import { tokenHash } from "@veylo/auth";
import {
  decryptAccountDisplayName,
  encryptAccountDisplayName,
  reencryptRevision,
  encryptAttachment,
  decryptAttachment,
  decryptItem,
  newWorkspace,
  workspaceKeyBytes,
  wrapWorkspaceKey,
  openWorkspaceKeyGrant,
  unlockWorkspaces,
  rotateWorkspaceForMembers,
  createWorkspaceKeyGrants,
  signWorkspaceCheckpoint,
  signWorkspaceMigration,
  workspaceCheckpointDigest,
  encryptItem,
  unlockWithAccessKey,
  unwrapVaultAccessKeyForDevice,
  deriveRecoveryPublicKey,
  generateDeviceKeyPair,
  deriveLegacyRecoveryAuthKeyPair,
  signLegacyMigration,
  signMigrationPeer,
  verifyMigrationPeer,
  encode,
  signLegacyAuthentication,
  verifyLegacyAuthentication,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  signRecoveryChallenge,
  unwrapAccessKeyWithRecovery,
  wrapVaultAccessKeyForDevice,
} from "@veylo/crypto";
import { D1AccountRepository, D1ItemRepository } from "@veylo/db";
import {
  attachmentSchema,
  WORKSPACE_GRANT_SUITE,
  PQ_REVIEW,
  requireValue,
  recoveryChangeTranscript,
} from "@veylo/shared";
import { d1, disposeD1, initD1 } from "../../../../tests/fixtures/d1";
import { assertDeviceProof } from "../devices/device-proof";
import { app } from "../index";
import {
  call,
  files,
  storedFile,
  env,
  makeDeviceProof,
  registerFixtureHooks,
  result,
  serverRequest,
} from "./api.fixture";

registerFixtureHooks();
beforeAll(initD1);
afterAll(disposeD1);

vi.hoisted(() => {
  vi.stubEnv("MODE", "pq-review");
});

const legacyPost = (path: string) =>
  app.request(
    serverRequest(path, {
      method: "POST",
      headers: {
        Origin: env.APP_ORIGIN,
        "Content-Type": "application/json",
        "X-Veylo-Request": "1",
      },
      body: "{}",
    }),
    undefined,
    env,
  );

it("rejects legacy writes without a suite but still permits logout", async () => {
  expect(await result(await legacyPost("/sync"))).toStrictEqual({
    status: 400,
    body: { error: "CLIENT_UPDATE_REQUIRED" },
  });
  expect((await legacyPost("/logout")).status).toBe(200);
});

it.for([
  {
    suite: 1,
    derivePreviousRoot: async (key: string, userId: string) =>
      (await deriveLegacyRecoveryAuthKeyPair(key, userId)).publicKey,
  },
  { suite: 2, derivePreviousRoot: deriveRecoveryPublicKey },
] as const)(
  "upgrades a recovered PQ device with a suite $suite recovery root",
  async ({ suite, derivePreviousRoot }) => {
    env.RECOVERY_MANAGEMENT = "review";
    env.DB = d1;
    const recoveryKey = generateRecoveryKey();
    const nextRecoveryKey = generateRecoveryKey();
    const original = await setupSyncedVault(recoveryKey);
    const { id: userId } = original.bundle;
    const deviceId = crypto.randomUUID();
    const cookie = crypto.randomUUID();
    const sessionHash = await tokenHash(cookie);
    const db = new D1AccountRepository(d1, sessionHash, 300_000);
    const previousDevice = await generateDeviceKeyPair(deviceId);
    const nextDevice = await generateDeviceKeyPair(deviceId);
    const next = await rotateVaultWithNewAccessKey(original.bundle, original.bundle.vaults[0].id, {
      recoveryKey,
      nextRecoveryKey,
    });
    const previousRecoveryPublicKey = await derivePreviousRoot(recoveryKey, userId);
    const recoveryPublicKey = await deriveRecoveryPublicKey(nextRecoveryKey, userId);
    const credential = { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] };
    await db.register({
      bundle: original.bundle,
      recoveryPublicKey: previousRecoveryPublicKey,
      minDeviceSuite: 1,
      deviceId,
      deviceHash: crypto.randomUUID(),
      name: "recovered PQ device",
      sessionHash,
      credential,
      signPublicKey: previousDevice.signPublicKey,
      encryptPublicKey: previousDevice.encryptPublicKey,
      keyFingerprint: previousDevice.fingerprint,
      expiresAt: Date.now() + 600_000,
    });
    const before = await result(
      await call("/keys", undefined, "GET", { Cookie: `veylo_session=${cookie}` }),
    );
    expect(before).toMatchObject({ status: 200, body: { minimumSuite: 1, recoverySuite: suite } });

    const transcript = recoveryChangeTranscript({
      bundle: next.bundle,
      baseVersion: 1,
      userId,
      deviceId,
      recoveryPublicKey,
      migration: nextDevice,
    });
    const { deviceProof } = await makeDeviceProof(
      "change-recovery",
      transcript,
      deviceId,
      nextDevice,
    );
    const recoveryChange = {
      recoveryPublicKey,
      ...(await signLegacyMigration({
        devicePrivateKey: previousDevice.signPrivateKey,
        recoveryKey,
        userId,
        transcript,
        recoverySuite: suite,
      })),
      recoverySignature: await signRecoveryChallenge(nextRecoveryKey, userId, transcript),
      deviceProof,
    };
    const grant = await wrapVaultAccessKeyForDevice({
      vakBytes: next.vakBytes,
      userId,
      approverDeviceId: deviceId,
      targetDeviceId: deviceId,
      approverSignKey: nextDevice.signPrivateKey,
      approverSignPublicKey: nextDevice.signPublicKey,
      targetSignPublicKey: nextDevice.signPublicKey,
      targetEncryptPublicKey: nextDevice.encryptPublicKey,
      accessKeyVersion: next.accessKeyVersion,
    });
    const response = await call(
      "/keys",
      {
        bundle: next.bundle,
        baseVersion: 1,
        nextAccessKeyVersion: next.accessKeyVersion,
        grants: [grant],
        recoveryChange,
      },
      "POST",
      { Cookie: `veylo_session=${cookie}` },
    );
    expect(response.status).toBe(200);
    expect(await db.account(userId)).toMatchObject({
      minDeviceSuite: 2,
      recoveryPublicKey,
      bundleVersion: 2,
    });
    expect((await db.deviceById(userId, deviceId))?.keyFingerprint).toBe(nextDevice.fingerprint);
  },
);

async function setupMigrationScenario(name?: string) {
  expect(PQ_REVIEW).toBe(true);
  env.RECOVERY_MANAGEMENT = "review";
  env.DB = d1;
  const recoveryKey = generateRecoveryKey();
  const nextRecoveryKey = generateRecoveryKey();
  const original = await setupSyncedVault(recoveryKey);
  const userId = original.bundle.id;
  const deviceId = crypto.randomUUID();
  const cookie = crypto.randomUUID();
  const sessionHash = await tokenHash(cookie);
  const db = new D1AccountRepository(d1, sessionHash, 300_000);
  const next = await rotateVaultWithNewAccessKey(original.bundle, original.bundle.vaults[0].id, {
    recoveryKey,
    nextRecoveryKey,
  });
  const recoveryPublicKey = await deriveRecoveryPublicKey(nextRecoveryKey, userId);
  const base = { bundle: next.bundle, baseVersion: 1 };
  const pair = await generateDeviceKeyPair(deviceId);
  const old = await legacyDevice(deviceId);
  const proof = await signLegacyAuthentication(old, "reauth", "reauth");
  expect(await verifyLegacyAuthentication(proof, "reauth", "reauth")).toBe(true);
  expect(await verifyLegacyAuthentication(proof, "different", "reauth")).toBe(false);
  const migrationDisplayName = name
    ? {
        previous: await encryptAccountDisplayName(original.bundle, original.keys, name),
        next: await encryptAccountDisplayName(
          next.bundle,
          await unlockWithAccessKey(next.bundle, next.vakBytes),
          name,
        ),
      }
    : undefined;
  const transcript = recoveryChangeTranscript({
    migrationDisplayName,
    ...base,
    userId,
    deviceId,
    recoveryPublicKey,
    migration: pair,
  });
  const { deviceProof } = await makeDeviceProof("change-recovery", transcript, deviceId, pair);
  const credential = { id: crypto.randomUUID(), publicKey: "AAAA", counter: 0, transports: [] };
  await db.register({
    encryptedDisplayName: migrationDisplayName?.previous,
    bundle: original.bundle,
    recoveryPublicKey: (await deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId)).publicKey,
    deviceId,
    deviceHash: crypto.randomUUID(),
    name: "test browser",
    sessionHash,
    credential,
    signPublicKey: old.signPublicKey,
    encryptPublicKey: old.encryptPublicKey,
    keyFingerprint: old.fingerprint,
    expiresAt: Date.now() + 600_000,
  });
  const login = await signLegacyAuthentication(old, "auth", "login");
  const stagedProof = (await makeDeviceProof("login", "auth", deviceId, pair)).deviceProof;
  const params = { purpose: "login" as const, expectedDeviceId: deviceId, challenge: "auth" };
  const dual = { ...login, stagedProof };
  await expect(assertDeviceProof(login, params)).rejects.toThrow("DEVICE_KEY_MISMATCH");
  await expect(assertDeviceProof(dual, { ...params, expectedKeys: old })).resolves.toMatchObject({
    signPublicKey: old.signPublicKey,
  });
  await expect(assertDeviceProof(dual, { ...params, expectedKeys: pair })).resolves.toMatchObject({
    signPublicKey: pair.signPublicKey,
  });
  await expect(assertDeviceProof(login, { ...params, expectedKeys: pair })).rejects.toThrow(
    "DEVICE_KEY_MISMATCH",
  );
  await expect(
    assertDeviceProof(dual, { ...params, expectedKeys: old, purpose: "reauth" }),
  ).rejects.toThrow("DEVICE_KEY_MISMATCH");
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
    migrationDisplayName,
    recoveryPublicKey,
    ...(await signLegacyMigration({
      devicePrivateKey: old.signPrivateKey,
      recoveryKey,
      userId,
      transcript,
    })),
    recoverySignature: await signRecoveryChallenge(nextRecoveryKey, userId, transcript),
    deviceProof,
  };
  const rotation = { ...base, nextAccessKeyVersion: next.accessKeyVersion, grants: [grant] };
  const body = { ...rotation, recoveryChange };

  // A repository without a bound session cannot select the session to keep alive.
  const previous = requireValue((await db.account(userId))?.recoveryPublicKey);
  await expect(
    new D1AccountRepository(d1).updateKeys(userId, next.bundle, 1, {
      nextAccessKeyVersion: next.accessKeyVersion,
      grants: [grant],
      recoveryChange: {
        previous,
        next: recoveryPublicKey,
        migration: {
          deviceId,
          previousKeys: {
            signPublicKey: old.signPublicKey,
            encryptPublicKey: old.encryptPublicKey,
          },
          keys: {
            signPublicKey: pair.signPublicKey,
            encryptPublicKey: pair.encryptPublicKey,
            keyFingerprint: pair.fingerprint,
          },
        },
      },
    }),
  ).rejects.toThrow("SESSION_EXPIRED");
  expect((await db.account(userId))?.bundleVersion).toBe(1);
  expect(await db.session(sessionHash)).toBeDefined();

  const update = (input: unknown) =>
    call("/keys", input, "POST", { Cookie: `veylo_session=${cookie}` });
  const invalid = { ...recoveryChange, legacyDeviceSignature: recoveryChange.previousSignature };
  expect((await update({ ...body, recoveryChange: invalid })).status).toBe(400);
  expect((await update({ ...body, grants: [] })).status).toBe(409);
  expect((await db.deviceById(userId, deviceId))?.signPublicKey).toBe(old.signPublicKey);
  for (const ephemeralPublicKey of [
    undefined,
    old.encryptPublicKey,
    grant.ephemeralPublicKey.slice(4),
    grant.ephemeralPublicKey.replace("VQ2_", "VQ3_"),
  ]) {
    expect((await update({ ...body, grants: [{ ...grant, ephemeralPublicKey }] })).status).toBe(
      400,
    );
  }
  const peer = crypto.randomUUID();
  await db.addDevice({
    id: peer,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "other device",
    status: "approved",
    signPublicKey: old.signPublicKey,
    encryptPublicKey: old.encryptPublicKey,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  const session = {
    id: crypto.randomUUID(),
    userId,
    deviceId,
    reauthAt: Date.now(),
    createdAt: Date.now(),
    expiresAt: Date.now() + 600_000,
  };
  const earlier = { ...session, id: crypto.randomUUID(), verifiedKeys: old };
  expect(await db.startPasskeySession(earlier, credential.id, "approved")).toBe(true);
  expect((await update(body)).status).toBe(409);
  expect(await db.session(earlier.id)).toBeDefined();
  const successor = crypto.randomUUID();
  const legacyKeys = await assertDeviceProof(proof, {
    purpose: "reauth",
    challenge: "reauth",
    expectedDeviceId: deviceId,
    expectedKeys: old,
  });
  expect(
    await new D1AccountRepository(d1, earlier.id).rotateSession({
      userId,
      deviceId,
      nextId: successor,
      credential,
      newCounter: 0,
      enroll: false,
      keys: legacyKeys,
    }),
  ).toBe(true);
  expect(await db.session(successor)).toBeDefined();
  expect(await db.changeDevice(userId, peer, "revoke")).toBe(true);
  const pending = {
    id: crypto.randomUUID(),
    userId,
    name: "pending",
    tokenHash: crypto.randomUUID(),
    status: "pending" as const,
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  };
  await db.addDevice(pending);
  for (const suite of ["1", "unknown"]) {
    const stale = await call("/keys", body, "POST", {
      Cookie: `veylo_session=${cookie}`,
      "X-Veylo-Suite": suite,
    });
    expect(stale.status).toBe(400);
    expect(await stale.json()).toStrictEqual({ error: "CLIENT_UPDATE_REQUIRED" });
  }
  expect((await db.account(userId))?.minDeviceSuite).toBe(1);
  return {
    db,
    userId,
    deviceId,
    cookie,
    sessionHash,
    original,
    next,
    recoveryKey,
    nextRecoveryKey,
    recoveryPublicKey,
    base,
    pair,
    old,
    credential,
    grant,
    rotation,
    body,
    update,
    session,
    successor,
    pending,
    legacyKeys,
  };
}

it("keeps the previous R2 registration on failure, swaps once and retries deletion", async () => {
  const { db, userId, original, next, body, update, cookie } = await setupMigrationScenario();
  const vault = original.bundle.vaults[0];
  const bytes = new Uint8Array([1, 2, 3]);
  const old = await encryptAttachment(
    requireValue(original.keys.get(vault.id)),
    vault.id,
    1,
    bytes,
  );
  const previous = `${userId}/${old.id}/${crypto.randomUUID()}`;
  await db.addAttachment({
    id: old.id,
    userId,
    vaultId: vault.id,
    objectKey: previous,
    createdAt: Date.now(),
  });
  const keys = await unlockWithAccessKey(next.bundle, next.vakBytes);
  const asset = await encryptAttachment(
    requireValue(keys.get(vault.id)),
    vault.id,
    2,
    bytes,
    old.id,
  );
  const headers = { Cookie: `veylo_session=${cookie}` };
  const replace = () => call("/files/" + old.id, { asset, iv: old.content.iv }, "POST", headers);
  const list = () => call(`/files?vaultId=${vault.id}&keyVersion=2`, {}, "POST", headers);
  expect((await list()).status).toBe(409);
  expect((await update(body)).status).toBe(200);
  expect(await result(await list())).toStrictEqual({ status: 200, body: [old.id] });
  files.get.mockResolvedValue(storedFile(JSON.stringify(old)));
  files.put.mockResolvedValueOnce(null);
  expect((await replace()).status).toBe(409);
  expect((await db.attachment(old.id))?.objectKey).toBe(previous);
  files.delete.mockRejectedValueOnce(new Error("offline"));
  expect(await result(await replace())).toStrictEqual({ status: 200, body: old.id });
  expect((await db.attachment(old.id))?.objectKey).not.toBe(previous);
  const uploaded = files.put.mock.calls.at(-1)?.[1];
  assert(uploaded instanceof Uint8Array);
  const encrypted = v.parse(attachmentSchema, JSON.parse(new TextDecoder().decode(uploaded)));
  expect(await decryptAttachment(keys, encrypted)).toStrictEqual(bytes);
  await expect(decryptAttachment(original.keys, encrypted)).rejects.toThrow("鍵の更新");
  files.get.mockResolvedValue(storedFile(JSON.stringify(asset)));
  expect((await replace()).status).toBe(409);
  expect((await list()).status).toBe(200);
  expect(files.delete).toHaveBeenLastCalledWith(previous);
});

it("replaces only historical personal ciphertext with the current suite and exact prior generation", async () => {
  const { db, userId, original, next, body, update, cookie, sessionHash } =
    await setupMigrationScenario();
  const repo = new D1ItemRepository(d1, sessionHash);
  const vault = original.bundle.vaults[0];
  const old = requireValue(original.keys.get(vault.id));
  const id = crypto.randomUUID();
  for (const baseVersion of [0, 1]) {
    const item = await encryptItem(old, vault.id, 1, id, { baseVersion });
    await repo.push(userId, { id: item.revisionId, item, baseVersion });
  }
  const [first, last] = (await repo.pull(userId, 0)).events;
  const key = requireValue((await unlockWithAccessKey(next.bundle, next.vakBytes)).get(vault.id));
  const request = async (event: typeof first, iv = event.item.content.iv) =>
    call(
      "/sync",
      {
        event: { ...event, item: await reencryptRevision(old, key, 2, event.item) },
        previous: { keyVersion: 1, iv },
      },
      "PUT",
      { Cookie: `veylo_session=${cookie}` },
    );
  expect((await request(first)).status).toBe(409);
  expect((await update(body)).status).toBe(200);
  delete env.CRYPTO_ROLLOUT;
  expect((await request(last)).status).toBe(409);
  expect((await request(first, last.item.content.iv)).status).toBe(409);
  expect(await result(await request(first))).toStrictEqual({ status: 200, body: first.cursor });
  expect((await request(first)).status).toBe(409);
  const page = await repo.pull(userId, 0);
  expect(page.events).toHaveLength(2);
  expect(page.events[1]).toStrictEqual(last);
  const saved = page.events[0];
  expect(saved).toStrictEqual({ ...first, item: saved.item });
  expect(await decryptItem(key, saved.item)).toStrictEqual({ baseVersion: 0 });
  await expect(decryptItem(old, saved.item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect((await db.account(userId))?.minDeviceSuite).toBe(2);
});

it("binds the display name to the signed rotation and preserves concurrent profile changes", async () => {
  const ctx = await setupMigrationScenario("移行前");
  const { db, userId, original, next, body, update } = ctx;
  const profile = requireValue(body.recoveryChange.migrationDisplayName);
  const changed = await encryptAccountDisplayName(original.bundle, original.keys, "更新");
  expect(
    (
      await update({
        ...body,
        recoveryChange: {
          ...body.recoveryChange,
          migrationDisplayName: { ...profile, next: changed },
        },
      })
    ).status,
  ).toBe(403);
  await db.updateDisplayName(userId, changed);
  expect((await update(body)).status).toBe(409);
  expect(await db.account(userId)).toMatchObject({
    minDeviceSuite: 1,
    encryptedDisplayName: changed,
  });
  await db.updateDisplayName(userId, profile.previous);
  expect((await update(body)).status).toBe(200);
  const changeName = (keyVersion?: number) =>
    call(
      "/account/display-name",
      {
        expectedUserId: userId,
        encryptedDisplayName: changed,
        keyVersion,
      },
      "POST",
      { Cookie: `veylo_session=${ctx.cookie}` },
    );
  expect((await changeName()).status).toBe(422);
  expect((await changeName(original.bundle.vaults[0].keyVersion)).status).toBe(422);
  const saved = requireValue((await db.account(userId))?.encryptedDisplayName);
  expect(
    await decryptAccountDisplayName(
      next.bundle,
      await unlockWithAccessKey(next.bundle, next.vakBytes),
      saved,
    ),
  ).toBe("移行前");
  await expect(decryptAccountDisplayName(original.bundle, original.keys, saved)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});

it("does not start registration on a remote review origin", async () => {
  env.APP_ORIGIN = "https://vault.example.org";
  const response = await call("/auth/register/options", { bundleId: crypto.randomUUID() });
  expect(response.status).toBe(503);
});

it("pauses upgrades without the rollout binding and resumes with the same proof", async () => {
  const ctx = await setupMigrationScenario();
  const gate = env.CRYPTO_ROLLOUT;
  delete env.CRYPTO_ROLLOUT;
  expect((await ctx.update(ctx.body)).status).toBe(503);
  env.CRYPTO_ROLLOUT = gate;
  expect((await ctx.update(ctx.body)).status).toBe(200);
});

it("binds a one-way upgrade to both recovery roots and all device grants (single device)", async () => {
  const ctx = await setupMigrationScenario();
  const response = await result(await ctx.update(ctx.body));
  expect(response).toMatchObject({ status: 200 });
  await assertPostUpgrade(ctx);
});

it("binds a one-way upgrade to both recovery roots, peer devices, and workspaces (multi device)", async () => {
  const ctx = await setupMigrationScenario();
  const {
    db,
    userId,
    deviceId,
    cookie,
    sessionHash,
    original,
    next,
    recoveryKey,
    nextRecoveryKey,
    recoveryPublicKey,
    base,
    pair,
    old,
    credential,
    grant,
    rotation,
    update,
    successor,
    pending,
  } = ctx;
  const id = crypto.randomUUID();
  const peerOld = await legacyDevice(id);
  const peerNext = await generateDeviceKeyPair(id);
  const context = {
    userId,
    baseVersion: 1,
    coordinatorId: deviceId,
    coordinatorFingerprint: pair.fingerprint,
  };
  const card = await signMigrationPeer(context, peerOld, peerNext);
  const peerGrant = await wrapVaultAccessKeyForDevice({
    vakBytes: next.vakBytes,
    userId,
    approverDeviceId: deviceId,
    targetDeviceId: id,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetSignPublicKey: peerNext.signPublicKey,
    targetEncryptPublicKey: peerNext.encryptPublicKey,
    accessKeyVersion: next.accessKeyVersion,
  });
  const first = await newWorkspace(original.bundle, original.keys, "before migration");
  const second = await newWorkspace(original.bundle, original.keys, "second");
  expect(await db.createWorkspace(userId, second)).toBe(true);
  const prior = await publishClassical(second, original, old, sessionHash);
  const owned = [
    { id: first.id, keyVersion: 1 },
    { id: second.id, keyVersion: 2, checkpointDigest: prior.checkpointDigest },
  ];
  const signed = async (receipt: typeof card, migrationWorkspaces = owned) => {
    const migrationPeers = [receipt];
    const message = recoveryChangeTranscript({
      ...base,
      userId,
      deviceId,
      recoveryPublicKey,
      migration: pair,
      migrationWorkspaces,
      migrationPeers,
    });
    return {
      ...rotation,
      grants: [grant, peerGrant],
      recoveryChange: {
        migrationPeers,
        migrationWorkspaces,
        recoveryPublicKey,
        ...(await signLegacyMigration({
          devicePrivateKey: old.signPrivateKey,
          recoveryKey,
          userId,
          transcript: message,
        })),
        recoverySignature: await signRecoveryChallenge(nextRecoveryKey, userId, message),
        deviceProof: (await makeDeviceProof("change-recovery", message, deviceId, pair))
          .deviceProof,
      },
    };
  };
  const request = await signed(card);
  env.WORKSPACE_KEY_DISTRIBUTION = undefined;
  expect((await update(request)).status).toBe(404);
  env.WORKSPACE_KEY_DISTRIBUTION = "review";
  expect(await db.createWorkspace(userId, first)).toBe(true);

  const invitation = {
    id: crypto.randomUUID(),
    workspaceId: first.id,
    tokenHash: crypto.randomUUID(),
    encryptedKey: requireValue(first.metadata),
    expiresAt: Date.now() + 600000,
  };
  const member = await setupSyncedVault(generateRecoveryKey());
  const memberId = member.bundle.id;
  const memberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const memberSession = crypto.randomUUID();
  const memberDb = new D1AccountRepository(d1, memberSession);
  await memberDb.register({
    bundle: member.bundle,
    deviceId: memberDevice.deviceId,
    deviceHash: crypto.randomUUID(),
    name: "other account",
    sessionHash: memberSession,
    credential: { ...credential, id: crypto.randomUUID() },
    minDeviceSuite: 2,
    recoveryPublicKey: member.recoveryPublicKey,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
    keyFingerprint: memberDevice.fingerprint,
    expiresAt: Date.now() + 600000,
  });
  const joining = {
    ...invitation,
    id: crypto.randomUUID(),
    tokenHash: crypto.randomUUID(),
    role: "viewer" as const,
  };
  await db.addInvitation(joining, 1, userId);
  const membershipId = crypto.randomUUID();
  const legacyRaw = await workspaceKeyBytes(original.keys, original.bundle, first);
  const memberAccess = await wrapWorkspaceKey(
    member.bundle,
    member.keys,
    first.id,
    legacyRaw,
    undefined,
    membershipId,
  );
  expect(
    await memberDb.joinWorkspace(memberId, joining.id, joining.tokenHash, {
      membershipId,
      access: memberAccess,
      keyVersion: 1,
    }),
  ).toBe(true);
  await db.addInvitation(invitation, 1, userId);
  expect(await db.invitation(invitation.id, invitation.tokenHash, userId)).toBeDefined();
  expect((await update(request)).status).toBe(409);
  await db.addDevice({
    ...pending,
    id,
    tokenHash: crypto.randomUUID(),
    status: "approved",
    signPublicKey: peerOld.signPublicKey,
    encryptPublicKey: old.encryptPublicKey,
    keyFingerprint: peerOld.fingerprint,
  });
  expect((await update(request)).status).toBe(409);
  expect((await db.account(userId))?.minDeviceSuite).toBe(1);
  expect(await db.session(successor)).toBeDefined();
  await d1
    .prepare("update devices set encrypt_public_key=? where id=?")
    .bind(peerOld.encryptPublicKey, id)
    .run();
  expect((await update(await signed({ ...card, expiresAt: Date.now() - 1 }))).status).toBe(400);
  expect((await update(await signed({ ...card, signature: grant.signature }))).status).toBe(400);
  expect(
    (
      await update(
        await signed(await signMigrationPeer({ ...context, baseVersion: 2 }, peerOld, peerNext)),
      )
    ).status,
  ).toBe(400);
  expect((await update({ ...request, grants: [grant] })).status).toBe(409);
  expect((await update(await signed(card, owned.slice(0, 1)))).status).toBe(409);
  expect(
    (
      await update(
        await signed(card, [owned[0], { ...owned[1], checkpointDigest: "A".repeat(43) }]),
      )
    ).status,
  ).toBe(409);
  expect((await db.listWorkspaces(userId)).some((w) => w.rotationPending)).toBe(false);
  expect(await result(await update(request))).toMatchObject({ status: 200 });
  const workspaces = await db.listWorkspaces(userId);
  expect(workspaces.filter((w) => w.rotationPending)).toHaveLength(2);
  expect(await db.invitation(invitation.id, invitation.tokenHash, userId)).toBeUndefined();
  expect(
    (await db.addInvitation({ ...invitation, id: crypto.randomUUID() }, 1, userId)).meta.changes,
  ).toBe(0);
  const workspace = requireValue(workspaces.find((w) => w.id === first.id));
  const keys = await unlockWithAccessKey(next.bundle, next.vakBytes);
  await unlockWorkspaces(keys, next.bundle, [workspace]);
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    next.bundle,
    keys,
    workspace,
  );
  const recipients = await db.listWorkspaceRecipients(userId, first.id);
  const owner = requireValue(recipients.find((r) => r.userId === userId));
  const members = [
    { membershipId: owner.membershipId, userId, role: owner.role },
    { membershipId, userId: memberId, role: joining.role },
  ];
  const metadata = requireValue(nextWorkspace.metadata);
  const history = requireValue(nextWorkspace.history);
  const checkpoint = await signWorkspaceCheckpoint(pair.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: first.id,
    ownerId: userId,
    ownerDeviceId: deviceId,
    ownerSignPublicKey: pair.signPublicKey,
    ownerEncryptPublicKey: pair.encryptPublicKey,
    ownerKeyFingerprint: pair.fingerprint,
    keyVersion: 2,
    rotationId: crypto.randomUUID(),
    rotatedAt: Date.now(),
    members,
    recipients,
    metadata,
    historyDigest: history.head.digest,
    removedMembershipIds: [],
  });
  const grants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: currentKeyBytes,
    checkpoint,
    approverDevice: pair,
    recipients,
  });
  expect(currentKeyBytes).not.toStrictEqual(legacyRaw);
  legacyRaw.fill(0);
  const publish = () =>
    call(
      `/workspaces/${first.id}/rotate`,
      {
        baseVersion: 1,
        baseMetadata: first.metadata,
        rotationId: checkpoint.rotationId,
        checkpoint,
        grants,
        metadata,
        history,
        removedMembershipIds: [],
      },
      "POST",
      { Cookie: `veylo_session=${cookie}` },
    );
  expect(await result(await publish())).toMatchObject({ status: 200, body: { replayed: false } });
  expect(await result(await publish())).toMatchObject({ status: 200, body: { replayed: true } });
  const issued = requireValue(
    await memberDb.claimWorkspaceKeyGrant(memberId, memberDevice.deviceId, first.id),
  );
  const claim = { grant: issued, targetUserId: memberId, targetDevice: memberDevice };
  await expect(
    openWorkspaceKeyGrant({ ...claim, pinnedOwnerKeyFingerprint: old.fingerprint }),
  ).rejects.toThrow("ワークスペース所有者の端末鍵ピンが一致しません");
  const opened = await openWorkspaceKeyGrant({
    ...claim,
    pinnedOwnerKeyFingerprint: pair.fingerprint,
  });
  expect(opened.rawKey).toStrictEqual(currentKeyBytes);
  expect(opened.role).toBe("viewer");
  expect(issued.membershipId).toBe(membershipId);
  opened.rawKey.fill(0);
  currentKeyBytes.fill(0);
  const published = await db.listWorkspaces(userId);
  expect(published.find((w) => w.id === first.id)).toMatchObject({
    keyVersion: 2,
    grantRequired: true,
  });
  expect(published.filter((w) => w.rotationPending).map((w) => w.id)).toStrictEqual([second.id]);
  expect(await db.listWorkspaceInvitations(userId, first.id)).toHaveLength(0);
  const priorCheckpoint = requireValue(await db.workspaceCheckpointAt(userId, second.id, 2));
  expect(await workspaceCheckpointDigest(priorCheckpoint)).toBe(prior.checkpointDigest);
  await unlockWorkspaces(keys, next.bundle, [prior.cached]);
  const migrated = await rotateWorkspaceForMembers(next.bundle, keys, prior.cached);
  const updatedRecipients = await db.listWorkspaceRecipients(userId, second.id);
  const migrationSignature = await signWorkspaceMigration(priorCheckpoint, old, pair);
  const successorCheckpoint = await signWorkspaceCheckpoint(pair.signPrivateKey, {
    ...checkpoint,
    workspaceId: second.id,
    keyVersion: 3,
    rotationId: crypto.randomUUID(),
    historyDigest: requireValue(migrated.nextWorkspace.history).head.digest,
    metadata: requireValue(migrated.nextWorkspace.metadata),
    members: priorCheckpoint.members,
    recipients: updatedRecipients,
    previousCheckpointDigest: prior.checkpointDigest,
    migrationSignature,
  });
  const updatedGrants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: migrated.currentKeyBytes,
    checkpoint: successorCheckpoint,
    approverDevice: pair,
    recipients: updatedRecipients,
  });
  migrated.currentKeyBytes.fill(0);
  const nextPayload = {
    rotationId: successorCheckpoint.rotationId,
    baseVersion: 2,
    baseMetadata: prior.cached.metadata,
    metadata: successorCheckpoint.metadata,
    history: migrated.nextWorkspace.history,
    removedMembershipIds: [],
    checkpoint: successorCheckpoint,
    grants: updatedGrants,
  };
  expect(
    await result(
      await call(`/workspaces/${second.id}/rotate`, nextPayload, "POST", {
        Cookie: `veylo_session=${cookie}`,
      }),
    ),
  ).toMatchObject({ status: 200, body: { replayed: false } });
  expect((await db.listWorkspaces(userId)).some((w) => w.rotationPending)).toBe(false);
  expect((await db.deviceById(userId, id))?.keyFingerprint).toBe(peerNext.fingerprint);
  expect((await db.getDeviceGrant(userId, id))?.grant).toStrictEqual(peerGrant);
  expect((await update(request)).status).toBe(409);
  await assertPostUpgrade(ctx);
});

async function assertPostUpgrade(ctx: Awaited<ReturnType<typeof setupMigrationScenario>>) {
  const {
    db,
    userId,
    deviceId,
    sessionHash,
    original,
    next,
    recoveryKey,
    nextRecoveryKey,
    pair,
    old,
    credential,
    grant,
    body,
    update,
    session,
    successor,
    pending,
    legacyKeys,
  } = ctx;
  expect(await db.session(successor)).toBeUndefined();
  expect(await db.deviceById(userId, deviceId)).toMatchObject({
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
    keyFingerprint: pair.fingerprint,
  });
  expect((await db.getDeviceGrant(userId, deviceId))?.grant).toStrictEqual(grant);
  expect((await update(body)).status).toBe(409);
  expect((await db.account(userId))?.minDeviceSuite).toBe(2);
  const nextId = crypto.randomUUID();
  const renew = (keys: typeof old | typeof pair) =>
    db.rotateSession({
      userId,
      deviceId,
      nextId,
      credential,
      newCounter: 0,
      enroll: false,
      keys: {
        signPublicKey: keys.signPublicKey,
        encryptPublicKey: keys.encryptPublicKey,
        keyFingerprint: keys.fingerprint,
      },
    });
  // Proof verification started before the upgrade. It must not renew or replace the session.
  for (const verifiedKeys of [
    old,
    { ...pair, encryptPublicKey: old.encryptPublicKey },
    { ...pair, signPublicKey: old.signPublicKey },
  ]) {
    expect(await renew(verifiedKeys)).toBe(false);
    expect(
      await db.startPasskeySession(
        { ...session, verifiedKeys },
        credential.id,
        "approved",
        sessionHash,
      ),
    ).toBe(false);
  }
  expect(await db.session(session.id)).toBeUndefined();
  expect(await db.session(nextId)).toBeUndefined();
  expect(
    await db.startPasskeySession({ ...session, verifiedKeys: pair }, credential.id, "approved"),
  ).toBe(true);
  expect((await update(body)).status).toBe(409);
  expect(await db.session(session.id)).toBeDefined();
  await expect(
    d1.prepare("UPDATE users SET min_device_suite = 1 WHERE id = ?").bind(userId).run(),
  ).rejects.toThrow("device suite mismatch");
  await expect(
    d1
      .prepare("UPDATE devices SET sign_public_key = ? WHERE id = ?")
      .bind(old.signPublicKey, deviceId)
      .run(),
  ).rejects.toThrow("device suite mismatch");
  await expect(
    db.upsertSelfGrant(userId, deviceId, { ...grant, ephemeralPublicKey: old.encryptPublicKey }),
  ).rejects.toHaveProperty("cause.message", expect.stringContaining("device suite mismatch"));
  expect((await db.getDeviceGrant(userId, deviceId))?.grant).toStrictEqual(grant);
  const committed = requireValue(await db.account(userId)).bundle;
  await expect(unwrapAccessKeyWithRecovery(committed, recoveryKey)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await unwrapAccessKeyWithRecovery(committed, nextRecoveryKey)).toStrictEqual(
    next.vakBytes,
  );
  const vault = committed.vaults[0];
  const access = await unwrapVaultAccessKeyForDevice({
    grant: requireValue(await db.getDeviceGrant(userId, deviceId)).grant,
    userId,
    approverPublicKey: pair.signPublicKey,
    targetDevice: pair,
    expectedAccessKeyVersion: next.accessKeyVersion,
  });
  await expect(unlockWithAccessKey(committed, original.vakBytes)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const current = requireValue((await unlockWithAccessKey(committed, access)).get(vault.id));
  const value = { title: "after migration" };
  const item = await encryptItem(current, vault.id, vault.keyVersion, crypto.randomUUID(), value);
  await expect(decryptItem(requireValue(original.keys.get(vault.id)), item)).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  expect(await decryptItem(current, item)).toStrictEqual(value);

  // Reopen the same D1 database with the classical build and the still-valid session ID.
  vi.stubEnv("MODE", "production");
  vi.resetModules();
  const classic = await import("@veylo/db");
  vi.stubEnv("MODE", "pq-review");
  const rollback = new classic.D1AccountRepository(d1);
  expect(await rollback.session(sessionHash)).toBeUndefined();
  expect(await rollback.approvedSessions(userId)).toStrictEqual([]);
  expect(await rollback.advanceCounter(credential.id, 0, 1)).toBeUndefined();
  expect(
    await rollback.addDevice({
      ...pending,
      id: crypto.randomUUID(),
      tokenHash: crypto.randomUUID(),
    }),
  ).toBeUndefined();
  expect(await rollback.enrollDeviceKey(userId, pending.id, legacyKeys)).toBe(false);
  expect((await db.deviceById(userId, pending.id))?.signPublicKey).toBeNull();
  expect(
    await rollback.startPasskeySession(
      { ...session, id: crypto.randomUUID(), verifiedKeys: pair },
      credential.id,
      "approved",
      sessionHash,
    ),
  ).toBe(false);
  const edit = { id: item.revisionId, item, baseVersion: 0 };
  await expect(new classic.D1ItemRepository(d1, sessionHash).push(userId, edit)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  await expect(new D1ItemRepository(d1, sessionHash).push(userId, edit)).resolves.toMatchObject({
    ok: true,
    event: { version: 1 },
  });
  expect(await renew(pair)).toBe(true);
  expect(await db.session(sessionHash)).toBeUndefined();
  expect(await db.session(nextId)).toBeDefined();
}

async function legacyDevice(deviceId: string) {
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const encryption = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, [
    "deriveBits",
  ]);
  const old = {
    deviceId,
    signPrivateKey: signing.privateKey,
    encryptPrivateKey: encryption.privateKey,
    signPublicKey: encode(new Uint8Array(await crypto.subtle.exportKey("spki", signing.publicKey))),
    encryptPublicKey: encode(
      new Uint8Array(await crypto.subtle.exportKey("spki", encryption.publicKey)),
    ),
    fingerprint: "",
  };
  const binding = JSON.stringify([
    "veylo",
    1,
    "device-binding",
    deviceId,
    old.signPublicKey,
    old.encryptPublicKey,
  ]);
  old.fingerprint = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(binding)),
  ).toString("base64url");
  return old;
}

it("requires both owner keys at the suite boundary and preserves retirement across device key changes", async () => {
  const a = await legacyDevice(crypto.randomUUID());
  const b = await legacyDevice(crypto.randomUUID());
  const member = {
    membershipId: crypto.randomUUID(),
    userId: crypto.randomUUID(),
    role: "editor" as const,
  };
  const recipient = (pair: typeof a) => ({
    ...member,
    deviceId: pair.deviceId,
    keyFingerprint: pair.fingerprint,
    signPublicKey: pair.signPublicKey,
    encryptPublicKey: pair.encryptPublicKey,
  });
  vi.stubEnv("MODE", "production");
  vi.resetModules();
  try {
    const classic = await import("@veylo/crypto");
    const { CLASSICAL_SUITE } = await import("@veylo/shared");
    const root = await classic.signWorkspaceCheckpoint(a.signPrivateKey, {
      v: 1,
      suite: CLASSICAL_SUITE,
      workspaceId: crypto.randomUUID(),
      ownerId: member.userId,
      ownerDeviceId: a.deviceId,
      ownerSignPublicKey: a.signPublicKey,
      ownerEncryptPublicKey: a.encryptPublicKey,
      ownerKeyFingerprint: a.fingerprint,
      rotationId: crypto.randomUUID(),
      metadata: { v: 1, iv: "A".repeat(16), data: "E".repeat(64) },
      removedMembershipIds: [],
      keyVersion: 2,
      historyDigest: "A".repeat(43),
      members: [member],
      recipients: [recipient(a), recipient(b)],
      rotatedAt: Date.now(),
    });
    vi.stubEnv("MODE", "pq-review");
    vi.resetModules();
    const pq = await import("@veylo/crypto");
    const shared = await import("@veylo/shared");
    const next = await pq.generateDeviceKeyPair(a.deviceId);
    const signature = await pq.signWorkspaceMigration(root, a, next);
    const recipients = [recipient(next)];
    const body = {
      ...root,
      suite: shared.WORKSPACE_GRANT_SUITE,
      ownerKeyFingerprint: next.fingerprint,
      ownerSignPublicKey: next.signPublicKey,
      ownerEncryptPublicKey: next.encryptPublicKey,
      keyVersion: 3,
      previousCheckpointDigest: await classic.workspaceCheckpointDigest(root),
      recipients,
      retiredDeviceIds: pq.retiredWorkspaceDevices(root, recipients),
      migrationSignature: signature,
    };
    expect(body.retiredDeviceIds).toStrictEqual([b.deviceId]);
    const signed = await pq.signWorkspaceCheckpoint(next.signPrivateKey, body);
    expect(await pq.verifyWorkspaceCheckpoint(root)).toBe(false);
    expect(await pq.verifyWorkspaceTransition(root, signed)).toBe(true);
    for (const override of [
      { migrationSignature: undefined },
      { migrationSignature: root.signature },
      { retiredDeviceIds: [] },
      { previousCheckpointDigest: "A".repeat(43) },
    ]) {
      expect(
        await pq.verifyWorkspaceTransition(
          root,
          await pq.signWorkspaceCheckpoint(next.signPrivateKey, { ...body, ...override }),
        ),
      ).toBe(false);
    }
    expect(await pq.verifyWorkspaceTransition({ ...root, signature: signature }, signed)).toBe(
      false,
    );
    await expect(pq.signWorkspaceMigration(root, b, next)).rejects.toThrow(
      "移行前の所有者端末を確認できません",
    );
  } finally {
    vi.stubEnv("MODE", "pq-review");
    vi.resetModules();
  }
});

async function publishClassical(
  workspace: Awaited<ReturnType<typeof newWorkspace>>,
  original: Awaited<ReturnType<typeof setupSyncedVault>>,
  old: Awaited<ReturnType<typeof legacyDevice>>,
  sessionHash: string,
) {
  vi.stubEnv("MODE", "production");
  vi.resetModules();
  try {
    const classic = await import("@veylo/crypto");
    const { CLASSICAL_SUITE } = await import("@veylo/shared");
    const { D1AccountRepository: Repository } = await import("@veylo/db");
    const repository = new Repository(d1, sessionHash);
    const userId = original.bundle.id;
    const recipients = await repository.listWorkspaceRecipients(userId, workspace.id);
    await classic.unlockWorkspaces(original.keys, original.bundle, [workspace]);
    const { nextWorkspace: cached, currentKeyBytes } = await classic.rotateWorkspaceForMembers(
      original.bundle,
      original.keys,
      workspace,
    );
    const history = requireValue(cached.history);
    const checkpoint = await classic.signWorkspaceCheckpoint(old.signPrivateKey, {
      v: 1,
      suite: CLASSICAL_SUITE,
      workspaceId: workspace.id,
      ownerId: userId,
      ownerDeviceId: old.deviceId,
      ownerSignPublicKey: old.signPublicKey,
      ownerEncryptPublicKey: old.encryptPublicKey,
      ownerKeyFingerprint: old.fingerprint,
      rotationId: crypto.randomUUID(),
      metadata: requireValue(cached.metadata),
      removedMembershipIds: [],
      keyVersion: 2,
      historyDigest: history.head.digest,
      members: [{ userId, membershipId: recipients[0].membershipId, role: "editor" }],
      recipients,
      rotatedAt: Date.now(),
    });
    const grants = await classic.createWorkspaceKeyGrants({
      workspaceKeyBytes: currentKeyBytes,
      checkpoint,
      approverDevice: old,
      recipients,
    });
    currentKeyBytes.fill(0);
    const checkpointDigest = await classic.workspaceCheckpointDigest(checkpoint);
    expect(
      await repository.rotateWorkspaceMembers(userId, workspace.id, {
        baseVersion: 1,
        rotationId: checkpoint.rotationId,
        checkpoint,
        checkpointDigest,
        requestDigest: crypto.randomUUID(),
        history,
        baseMetadata: workspace.metadata,
        metadata: checkpoint.metadata,
        removedMembershipIds: [],
        grants,
      }),
    ).toBe("committed");
    return { cached, checkpointDigest };
  } finally {
    vi.stubEnv("MODE", "pq-review");
    vi.resetModules();
  }
}

it("rejects migration peers with mismatched devices and invalid signatures or bytes", async () => {
  const deviceId = crypto.randomUUID();
  const previous = await legacyDevice(deviceId);
  const next = await generateDeviceKeyPair(deviceId);
  const other = await generateDeviceKeyPair(crypto.randomUUID());
  const context = {
    userId: crypto.randomUUID(),
    baseVersion: 3,
    coordinatorId: crypto.randomUUID(),
    coordinatorFingerprint: previous.fingerprint,
  };
  using clock = vi.spyOn(Date, "now").mockReturnValue(1700000000000);
  const peer = await signMigrationPeer(context, previous, next);
  expect(await verifyMigrationPeer(context, peer)).toBe(true);
  expect(await verifyMigrationPeer({ ...context, userId: crypto.randomUUID() }, peer)).toBe(false);
  expect(await verifyMigrationPeer(context, { ...peer, deviceId: other.deviceId })).toBe(false);
  expect(await verifyMigrationPeer(context, { ...peer, signature: "not-bytes" })).toBe(false);
  expect(await verifyMigrationPeer(context, { ...peer, legacySignature: "not-bytes" })).toBe(false);
  const tampered = (await signMigrationPeer({ ...context, baseVersion: 4 }, previous, next))
    .signature;
  expect(await verifyMigrationPeer(context, { ...peer, signature: tampered })).toBe(false);
  await expect(signMigrationPeer(context, previous, other)).rejects.toThrow("端末鍵が一致しません");
  // Keep the signed expiry intact so the clock alone determines acceptance.
  clock.mockReturnValue(peer.expiresAt - 30 * 60 * 1000 - 1);
  expect(await verifyMigrationPeer(context, peer)).toBe(false);
  clock.mockReturnValue(peer.expiresAt - 1);
  expect(await verifyMigrationPeer(context, peer)).toBe(true);
  clock.mockReturnValue(peer.expiresAt);
  expect(await verifyMigrationPeer(context, peer)).toBe(false);
  clock.mockReturnValue(peer.expiresAt + 1);
  expect(await verifyMigrationPeer(context, peer)).toBe(false);
});
