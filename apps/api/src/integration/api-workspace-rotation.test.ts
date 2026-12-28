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

it("serves recipients, rotation commits/replays/conflicts, grant claim with proof, and fail-closed authorization", async () => {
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

  // Recipients endpoint checks owner and returns recipients list.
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
  accounts.listWorkspaceRecipients.mockResolvedValue([recipient]);
  expect(await result(await call(`/workspaces/${workspaceId}/recipients`))).toEqual({
    status: 200,
    body: [recipient],
  });

  accounts.workspaceCheckpointAt.mockResolvedValueOnce(checkpoint);
  expect(await result(await call(`/workspaces/${workspaceId}/checkpoints/2`))).toEqual({
    status: 200,
    body: checkpoint,
  });
  accounts.workspaceCheckpointAt.mockResolvedValueOnce(undefined);
  expect((await call(`/workspaces/${workspaceId}/checkpoints/2`)).status).toBe(404);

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
  expect(await result(await call(`/workspaces/${workspaceId}/rotate`, rotateBody))).toEqual({
    status: 200,
    body: { ok: true, replayed: true },
  });
  expect(notifyRoom).not.toHaveBeenCalled();

  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("committed");
  expect(await result(await call(`/workspaces/${workspaceId}/rotate`, rotateBody))).toEqual({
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
  expect((await rotateWith({ ...wrap, recoveryVersion: 2 })).status).toBe(409);
  expect((await rotateWith({ ...wrap, keyVersion: 3 })).status).toBe(400);
  accounts.rotateWorkspaceMembers.mockResolvedValueOnce("committed");
  expect((await rotateWith(wrap)).status).toBe(200);
  expect(accounts.rotateWorkspaceMembers).toHaveBeenLastCalledWith(
    userId,
    workspaceId,
    expect.objectContaining({ recovery: { wrap, publicKey: recoveryPublicKey } }),
  );
  accounts.ownerRecoveryWraps.mockResolvedValue([wrap]);
  expect(await result(await call("/workspaces/recovery"))).toEqual({ status: 200, body: [wrap] });
  expect(accounts.ownerRecoveryWraps).toHaveBeenCalledWith(userId);

  // Grant claim challenge + proof verification + missing/found handling.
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

  accounts.consumeChallenge.mockResolvedValueOnce({
    challenge: optionsBody.challenge,
    purpose: "workspace-grant",
    userId: crypto.randomUUID(),
    sessionId: session.id,
    deviceId: ownerDevice.deviceId,
  });
  expect(
    (
      await call(`/workspaces/${workspaceId}/grant`, { deviceProof: proof }, "POST", {
        Cookie: `${challengeCookie}; veylo_session=session-token`,
      })
    ).status,
  ).toBe(400);

  accounts.consumeChallenge.mockResolvedValue({
    challenge: optionsBody.challenge,
    purpose: "workspace-grant",
    userId,
    sessionId: session.id,
    deviceId: ownerDevice.deviceId,
  });
  accounts.claimWorkspaceKeyGrant.mockResolvedValueOnce(undefined);
  expect(
    (
      await call(`/workspaces/${workspaceId}/grant`, { deviceProof: proof }, "POST", {
        Cookie: `${challengeCookie}; veylo_session=session-token`,
      })
    ).status,
  ).toBe(404);

  accounts.claimWorkspaceKeyGrant.mockResolvedValueOnce(grants[0]);
  expect(
    await result(
      await call(`/workspaces/${workspaceId}/grant`, { deviceProof: proof }, "POST", {
        Cookie: `${challengeCookie}; veylo_session=session-token`,
      }),
    ),
  ).toEqual({ status: 200, body: { grant: grants[0] } });

  expect((await call(`/workspaces/${workspaceId}/access`, {}, "PUT")).status).toBe(404);
});

it("keeps key distribution endpoints off without the review binding", async () => {
  delete env.WORKSPACE_KEY_DISTRIBUTION;
  expect(await result(await call("/workspaces/recovery"))).toEqual({ status: 200, body: [] });
  delete env.RECOVERY_MANAGEMENT;
  expect((await call("/workspaces/recovery")).status).toBe(404);
  const route = `/workspaces/${crypto.randomUUID()}`;
  expect((await call(`${route}/recipients`)).status).toBe(404);
  expect((await call(`${route}/rotate`, {})).status).toBe(404);
  expect((await call(`${route}/checkpoints/2`)).status).toBe(404);
});
