import * as v from "valibot";
import { assert, expect, it, vi } from "vite-plus/test";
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
  deriveRecoveryPublicKey,
  signRecoveryChallenge,
  workspaceCheckpointDigest,
  createWorkspaceKeyGrants,
  generateDeviceKeyPair,
  generateRecoveryKey,
  newWorkspace,
  rotateWorkspaceForMembers,
  setupVault,
  signDeviceProof,
  signWorkspaceCheckpoint,
  unlockWorkspaces,
} from "@veylo/crypto";
import {
  PQ_REVIEW,
  WORKSPACE_GRANT_SUITE,
  deviceChallengeSchema,
  ownerRecoveryTranscript,
} from "@veylo/shared";
import { requireValue } from "../../../../tests/fixtures/required";
import {
  accounts,
  bundle,
  call,
  deviceId,
  env,
  notifyRoom,
  registerFixtureHooks,
  result,
  session,
  userId,
} from "./api.fixture";

registerFixtureHooks();

async function rotationFixture() {
  const ownerDevice = await generateDeviceKeyPair(deviceId);
  const memberDevice = await generateDeviceKeyPair(crypto.randomUUID());
  const personal = bundle.vaults[0];
  const owner = await setupVault(generateRecoveryKey());
  const workspaceCreated = await newWorkspace(owner.bundle, owner.keys, "Workspace");
  const workspaceId = workspaceCreated.id;
  await unlockWorkspaces(owner.keys, owner.bundle, [workspaceCreated]);
  const workspaceObj = { ...workspaceCreated, ownerId: userId };
  const { nextWorkspace, currentKeyBytes } = await rotateWorkspaceForMembers(
    owner.bundle,
    owner.keys,
    workspaceObj,
  );
  const membershipId = crypto.randomUUID();
  const memberUserId = crypto.randomUUID();
  const recipient = {
    membershipId,
    userId: memberUserId,
    role: "editor" as const,
    deviceId: memberDevice.deviceId,
    keyFingerprint: memberDevice.fingerprint,
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
  };
  const checkpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId,
    ownerId: userId,
    ownerDeviceId: ownerDevice.deviceId,
    ownerSignPublicKey: ownerDevice.signPublicKey,
    ownerEncryptPublicKey: ownerDevice.encryptPublicKey,
    rotationId: crypto.randomUUID(),
    metadata: requireValue(nextWorkspace.metadata),
    removedMembershipIds: [],
    ownerKeyFingerprint: ownerDevice.fingerprint,
    keyVersion: 2,
    historyDigest: requireValue(nextWorkspace.history).head.digest,
    members: [{ membershipId, userId: memberUserId, role: "editor" }],
    recipients: [recipient],
    rotatedAt: Date.now(),
  });
  const grants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: currentKeyBytes,
    checkpoint,
    approverDevice: ownerDevice,
    recipients: [recipient],
  });
  currentKeyBytes.fill(0);

  accounts.vault.mockResolvedValue({
    id: workspaceId,
    userId,
    kind: "workspace",
    deleted: false,
    keyVersion: 1,
  });
  accounts.account.mockResolvedValue({
    bundle: {
      ...bundle,
      vaults: [
        {
          ...personal,
          id: owner.bundle.vaults[0].id,
          keyVersion: owner.bundle.vaults[0].keyVersion,
        },
      ],
    },
  });
  accounts.deviceById.mockResolvedValue({
    id: ownerDevice.deviceId,
    userId,
    status: "approved",
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
    keyFingerprint: ownerDevice.fingerprint,
  });
  const rotateBody = {
    rotationId: checkpoint.rotationId,
    baseVersion: 1,
    baseMetadata: workspaceCreated.metadata,
    metadata: requireValue(nextWorkspace.metadata),
    history: requireValue(nextWorkspace.history),
    removedMembershipIds: [],
    checkpoint,
    grants,
  };

  return { owner, ownerDevice, memberDevice, recipient, workspaceId, nextWorkspace, rotateBody };
}

it("serves recipients, rotation commits/replays/conflicts, grant claim with proof, and fail-closed authorization", async () => {
  const { owner, ownerDevice, memberDevice, recipient, workspaceId, rotateBody } =
    await rotationFixture();
  const { checkpoint, grants } = rotateBody;
  accounts.listWorkspaceRecipients.mockResolvedValue([recipient]);
  expect(await result(await call(`/workspaces/${workspaceId}/recipients`))).toStrictEqual({
    status: 200,
    body: [recipient],
  });

  accounts.workspaceCheckpointAt.mockResolvedValueOnce(checkpoint);
  expect(await result(await call(`/workspaces/${workspaceId}/checkpoints/2`))).toStrictEqual({
    status: 200,
    body: checkpoint,
  });
  accounts.workspaceCheckpointAt.mockResolvedValueOnce(undefined);
  expect((await call(`/workspaces/${workspaceId}/checkpoints/2`)).status).toBe(404);

  // Rejects mismatched scope, unapproved/wrong owner device keys, tampered checkpoint, and conflicts.
  expect(
    (
      await call(`/workspaces/${workspaceId}/rotate`, {
        ...rotateBody,
        history: { ...rotateBody.history, vaultId: crypto.randomUUID() },
      })
    ).status,
  ).toBe(400);
  accounts.deviceById.mockResolvedValueOnce({
    id: ownerDevice.deviceId,
    userId,
    status: "pending",
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
    keyFingerprint: ownerDevice.fingerprint,
  });
  expect((await call(`/workspaces/${workspaceId}/rotate`, rotateBody)).status).toBe(403);
  accounts.deviceById.mockResolvedValueOnce({
    id: ownerDevice.deviceId,
    userId,
    status: "approved",
    signPublicKey: null,
    encryptPublicKey: null,
    keyFingerprint: null,
  });
  expect((await call(`/workspaces/${workspaceId}/rotate`, rotateBody)).status).toBe(403);
  accounts.deviceById.mockResolvedValueOnce({
    id: ownerDevice.deviceId,
    userId,
    status: "approved",
    signPublicKey: memberDevice.signPublicKey,
    encryptPublicKey: memberDevice.encryptPublicKey,
    keyFingerprint: memberDevice.fingerprint,
  });
  expect((await call(`/workspaces/${workspaceId}/rotate`, rotateBody)).status).toBe(403);
  expect(
    (
      await call(`/workspaces/${workspaceId}/rotate`, {
        ...rotateBody,
        checkpoint: { ...checkpoint, signature: "A".repeat(86) },
      })
    ).status,
  ).toBe(400);

  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("conflict");
  expect((await call(`/workspaces/${workspaceId}/rotate`, rotateBody)).status).toBe(409);

  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("replayed");
  expect(await result(await call(`/workspaces/${workspaceId}/rotate`, rotateBody))).toStrictEqual({
    status: 200,
    body: { ok: true, replayed: true },
  });
  expect(notifyRoom).not.toHaveBeenCalled();

  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("committed");
  expect(await result(await call(`/workspaces/${workspaceId}/rotate`, rotateBody))).toStrictEqual({
    status: 200,
    body: { ok: true, replayed: false },
  });
  expect(notifyRoom).toHaveBeenCalled();

  const wrap = {
    workspaceId,
    keyVersion: 2,
    recoveryVersion: 1,
    checkpointDigest: await workspaceCheckpointDigest(checkpoint),
    wrappedKey: { v: 1 as const, iv: "A".repeat(16), data: "B".repeat(64) },
  };
  const signature = await signRecoveryChallenge(
    owner.recoveryKey,
    userId,
    ownerRecoveryTranscript(userId, wrap),
  );
  const recoveryPublicKey = await deriveRecoveryPublicKey(owner.recoveryKey, userId);
  accounts.account.mockResolvedValue({ bundle, recoveryPublicKey });
  const rotateWith = (recoveryWrap: typeof wrap) =>
    call(`/workspaces/${workspaceId}/rotate`, {
      ...rotateBody,
      recovery: { wrap: recoveryWrap, signature },
    });
  delete env.RECOVERY_MANAGEMENT;
  expect(await result(await rotateWith(wrap))).toStrictEqual({
    status: 404,
    body: { error: "NOT_FOUND" },
  });
  env.RECOVERY_MANAGEMENT = "review";
  expect(await result(await rotateWith({ ...wrap, recoveryVersion: 2 }))).toStrictEqual({
    status: 409,
    body: { error: "KEY_CONFLICT" },
  });
  const invalidRecovery = { status: 400, body: { error: "RECOVERY_KEY_INVALID" } };
  accounts.account.mockResolvedValueOnce({ bundle });
  expect(await result(await rotateWith(wrap))).toStrictEqual(invalidRecovery);
  expect(await result(await rotateWith({ ...wrap, keyVersion: 3 }))).toStrictEqual(invalidRecovery);
  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("committed");
  expect((await rotateWith(wrap)).status).toBe(200);
  expect(accounts.rotateWorkspaceMembers).toHaveBeenLastCalledWith(
    userId,
    workspaceId,
    expect.objectContaining({ recovery: { wrap, publicKey: recoveryPublicKey } }),
  );
  accounts.ownerRecoveryWraps.mockResolvedValue([wrap]);
  expect(await result(await call("/workspaces/recovery"))).toStrictEqual({
    status: 200,
    body: [wrap],
  });
  expect(accounts.ownerRecoveryWraps).toHaveBeenCalledWith(userId);

  // Grant claim challenge + proof verification + missing/found handling.
  for (const vault of [undefined, { kind: "personal" }, { kind: "workspace", deleted: true }]) {
    accounts.vault.mockResolvedValueOnce(vault);
    expect((await call(`/workspaces/${workspaceId}/grant/options`, {})).status).toBe(404);
  }
  const optionsRes = await call(`/workspaces/${workspaceId}/grant/options`, {});
  expect(optionsRes.status).toBe(200);
  const optionsBody = v.parse(deviceChallengeSchema, await optionsRes.json());
  const setCookie = optionsRes.headers.get("set-cookie");
  assert(setCookie);
  const challengeCookie = setCookie.split(";")[0];
  const proof = {
    deviceId: ownerDevice.deviceId,
    signPublicKey: ownerDevice.signPublicKey,
    encryptPublicKey: ownerDevice.encryptPublicKey,
    signature: await signDeviceProof(ownerDevice.signPrivateKey, {
      purpose: "workspace-grant",
      challenge: optionsBody.challenge,
      deviceId: ownerDevice.deviceId,
      signPublicKey: ownerDevice.signPublicKey,
      encryptPublicKey: ownerDevice.encryptPublicKey,
    }),
  };

  const challenge = {
    challenge: optionsBody.challenge,
    purpose: "workspace-grant",
    userId,
    sessionId: session.id,
    deviceId: ownerDevice.deviceId,
  };
  const claim = () =>
    call(`/workspaces/${workspaceId}/grant`, { deviceProof: proof }, "POST", {
      Cookie: `${challengeCookie}; veylo_session=session-token`,
    });
  for (const field of ["userId", "sessionId", "deviceId"]) {
    accounts.consumeChallenge.mockResolvedValueOnce({ ...challenge, [field]: crypto.randomUUID() });
    expect(await result(await claim())).toStrictEqual({
      status: 400,
      body: { error: "INVALID_REQUEST" },
    });
  }
  expect(accounts.claimWorkspaceKeyGrant).not.toHaveBeenCalled();
  accounts.consumeChallenge.mockResolvedValue(challenge);
  accounts.claimWorkspaceKeyGrant.mockResolvedValueOnce(undefined);
  expect(await result(await claim())).toStrictEqual({
    status: 404,
    body: { error: "GRANT_NOT_FOUND" },
  });
  accounts.claimWorkspaceKeyGrant.mockResolvedValueOnce(grants[0]);
  expect(await result(await claim())).toStrictEqual({ status: 200, body: { grant: grants[0] } });

  expect((await call(`/workspaces/${workspaceId}/access`, {}, "PUT")).status).toBe(404);
});

it("keeps key distribution endpoints off without the review binding", async () => {
  delete env.WORKSPACE_KEY_DISTRIBUTION;
  expect(await result(await call("/workspaces/recovery"))).toStrictEqual({ status: 200, body: [] });
  delete env.RECOVERY_MANAGEMENT;
  expect((await call("/workspaces/recovery")).status).toBe(404);
  const route = `/workspaces/${crypto.randomUUID()}`;
  expect((await call(`${route}/recipients`)).status).toBe(404);
  expect((await call(`${route}/rotate`, {})).status).toBe(404);
  expect((await call(`${route}/checkpoints/2`)).status).toBe(404);
});

const migrationSignature = "A".repeat(86);
const migrationFields = PQ_REVIEW ? [{ migrationSignature }] : [];

it("rejects transition fields on a first checkpoint before committing", async () => {
  const { workspaceId, rotateBody, recipient, ownerDevice } = await rotationFixture();
  const path = `/workspaces/${workspaceId}/rotate`;
  const { checkpoint } = rotateBody;
  const previousCheckpointDigest = await workspaceCheckpointDigest(checkpoint);
  const admission = {
    offer: {
      workspaceId,
      previousCheckpointDigest,
      ownerId: userId,
      ownerDeviceId: deviceId,
      ownerKeyFingerprint: ownerDevice.fingerprint,
      role: recipient.role,
      requestId: crypto.randomUUID(),
      nonce: crypto.randomUUID(),
      expiresAt: Date.now() + 60000,
    },
    recipient,
    signature: checkpoint.signature,
  };

  const fields = [
    { previousCheckpointDigest },
    { retiredDeviceIds: [crypto.randomUUID()] },
    { admission },
    ...migrationFields,
  ];
  for (const extra of fields) {
    const signed = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
      ...checkpoint,
      recipients: [],
      ...extra,
    });
    expect(
      await result(await call(path, { ...rotateBody, checkpoint: signed, grants: [] })),
    ).toStrictEqual({
      status: 409,
      body: { error: "KEY_CONFLICT" },
    });
  }
  expect(accounts.rotateWorkspaceMembers).not.toHaveBeenCalled();
});

it.skipIf(PQ_REVIEW)("rejects a migration signature at the classical schema boundary", async () => {
  const { workspaceId, rotateBody } = await rotationFixture();
  const path = `/workspaces/${workspaceId}/rotate`;
  const { checkpoint } = rotateBody;
  // The classical schema rejects migration signatures before transition validation.
  expect(
    await result(
      await call(path, {
        ...rotateBody,
        checkpoint: { ...checkpoint, migrationSignature },
      }),
    ),
  ).toStrictEqual({ status: 400, body: { error: "INVALID_REQUEST" } });
  expect(accounts.rotateWorkspaceMembers).not.toHaveBeenCalled();
});

it("requires a previous checkpoint, recovery and a valid owner reset transition", async () => {
  const { owner, ownerDevice, memberDevice, recipient, nextWorkspace, workspaceId, rotateBody } =
    await rotationFixture();
  const member = { membershipId: recipient.membershipId, userId, role: recipient.role };
  const previous = await signWorkspaceCheckpoint(memberDevice.signPrivateKey, {
    ...rotateBody.checkpoint,
    ownerDeviceId: memberDevice.deviceId,
    ownerKeyFingerprint: memberDevice.fingerprint,
    ownerSignPublicKey: memberDevice.signPublicKey,
    ownerEncryptPublicKey: memberDevice.encryptPublicKey,
    members: [member],
    recipients: [{ ...recipient, userId }],
  });
  await unlockWorkspaces(owner.keys, owner.bundle, [nextWorkspace]);
  const { nextWorkspace: reset, currentKeyBytes } = await rotateWorkspaceForMembers(
    owner.bundle,
    owner.keys,
    nextWorkspace,
  );
  const history = requireValue(reset.history);
  const metadata = requireValue(reset.metadata);
  const recipients = [
    {
      ...member,
      deviceId,
      signPublicKey: ownerDevice.signPublicKey,
      encryptPublicKey: ownerDevice.encryptPublicKey,
      keyFingerprint: ownerDevice.fingerprint,
    },
  ];
  const checkpoint = await signWorkspaceCheckpoint(ownerDevice.signPrivateKey, {
    ...rotateBody.checkpoint,
    rotationId: crypto.randomUUID(),
    ownerReset: true,
    keyVersion: 3,
    historyDigest: history.head.digest,
    metadata,
    previousCheckpointDigest: await workspaceCheckpointDigest(previous),
    retiredDeviceIds: [memberDevice.deviceId],
    members: [member],
    recipients,
  });
  const grants = await createWorkspaceKeyGrants({
    workspaceKeyBytes: currentKeyBytes,
    checkpoint,
    approverDevice: ownerDevice,
    recipients,
  });
  currentKeyBytes.fill(0);
  const body = {
    baseVersion: 2,
    baseMetadata: rotateBody.metadata,
    metadata,
    history,
    rotationId: checkpoint.rotationId,
    removedMembershipIds: [],
    checkpoint,
    grants,
  };
  const wrap = {
    workspaceId,
    keyVersion: 3,
    recoveryVersion: 1,
    checkpointDigest: await workspaceCheckpointDigest(checkpoint),
    wrappedKey: { v: 1 as const, iv: "A".repeat(16), data: "B".repeat(64) },
  };
  const recovery = {
    wrap,
    signature: await signRecoveryChallenge(
      owner.recoveryKey,
      userId,
      ownerRecoveryTranscript(userId, wrap),
    ),
  };
  accounts.account.mockResolvedValue({
    bundle,
    recoveryPublicKey: await deriveRecoveryPublicKey(owner.recoveryKey, userId),
  });
  const path = `/workspaces/${workspaceId}/rotate`;
  const conflict = { status: 409, body: { error: "KEY_CONFLICT" } };
  accounts.workspaceCheckpointAt.mockResolvedValueOnce(undefined).mockResolvedValue(previous);
  expect(await result(await call(path, { ...body, recovery }))).toStrictEqual(conflict);
  expect(await result(await call(path, body))).toStrictEqual(conflict);
  const other = await signWorkspaceCheckpoint(memberDevice.signPrivateKey, {
    ...previous,
    rotationId: crypto.randomUUID(),
  });
  accounts.workspaceCheckpointAt.mockResolvedValueOnce(other);
  expect(await result(await call(path, { ...body, recovery }))).toStrictEqual(conflict);
  expect(accounts.rotateWorkspaceMembers).not.toHaveBeenCalled();
  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("committed");
  expect((await call(path, { ...body, recovery })).status).toBe(200);
});
