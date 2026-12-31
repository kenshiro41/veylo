import { expect, it, onTestFinished } from "vite-plus/test";
import {
  WORKSPACE_GRANT_SUITE,
  requireValue,
  type WorkspaceCheckpoint,
  type WorkspaceRecipientDevice,
} from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { d1 } from "../../../tests/fixtures/d1";
import { register, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository, database, eq, schema } from "./index";
import { type RotateWorkspaceMembersInput } from "./workspace-grants";

registerFixtureHooks();

const pub = "A".repeat(88);
const fp = "B".repeat(43);
const sig = "C".repeat(86);

function makeHistorySegment(vaultId: string, baseVersion: number, marker = "D"): KeyHistorySegment {
  return {
    v: 1,
    kind: "workspace",
    vaultId,
    head: { keyVersion: baseVersion + 1, digest: marker.repeat(43) },
    previous: null,
    keyVersions: Array.from({ length: baseVersion }, (_, index) => index + 1),
    envelope: { v: 1, iv: "A".repeat(16), data: marker.repeat(64) },
  };
}

function makeRotation(
  f: Awaited<ReturnType<typeof setupSharedFixture>>,
  recipients: WorkspaceRecipientDevice[],
  history: KeyHistorySegment,
) {
  const rotationId = crypto.randomUUID();
  const removedMembershipIds: string[] = [f.membership2];
  const members = [
    ...new Map(
      recipients.map(({ membershipId, userId, role }) => [
        membershipId,
        { membershipId, userId, role },
      ]),
    ).values(),
  ];
  const checkpoint: WorkspaceCheckpoint = {
    v: 1,
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: f.workspaceId,
    ownerId: f.owner.bundle.id,
    ownerDeviceId: f.owner.deviceId,
    ownerSignPublicKey: pub,
    ownerEncryptPublicKey: pub,
    ownerKeyFingerprint: fp,
    keyVersion: history.head.keyVersion,
    historyDigest: history.head.digest,
    rotationId,
    metadata: history.envelope,
    removedMembershipIds,
    members,
    recipients,
    rotatedAt: Date.now(),
    signature: sig,
  };
  const grants = recipients.map((recipient) => ({
    id: crypto.randomUUID(),
    suite: WORKSPACE_GRANT_SUITE,
    workspaceId: f.workspaceId,
    keyVersion: checkpoint.keyVersion,
    historyDigest: checkpoint.historyDigest,
    membershipId: recipient.membershipId,
    targetUserId: recipient.userId,
    targetDeviceId: recipient.deviceId,
    targetKeyFingerprint: recipient.keyFingerprint,
    approverDeviceId: checkpoint.ownerDeviceId,
    approverSignPublicKey: pub,
    approverKeyFingerprint: fp,
    ephemeralPublicKey: pub,
    wrappedKey: { v: 1 as const, iv: "A".repeat(16), data: "E".repeat(64) },
    signature: sig,
    createdAt: Date.now(),
  }));
  return {
    rotationId,
    requestDigest: "A".repeat(43),
    checkpointDigest: history.head.digest,
    baseVersion: history.head.keyVersion - 1,
    baseMetadata: f.ownerAccess.wrappedKey,
    metadata: history.envelope,
    history,
    removedMembershipIds,
    checkpoint,
    grants,
  };
}

async function setupSharedFixture() {
  const [owner, member, secondMember] = await Promise.all([register(), register(), register()]);
  const ownerDb = new D1AccountRepository(d1, owner.sessionHash, 60_000);
  const memberDb = new D1AccountRepository(d1, member.sessionHash);
  const secondDb = new D1AccountRepository(d1, secondMember.sessionHash);

  expect(
    await ownerDb.enrollDeviceKey(owner.bundle.id, owner.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(true);
  expect(
    await memberDb.enrollDeviceKey(member.bundle.id, member.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(true);

  const workspaceId = crypto.randomUUID();
  const [ownerVault] = owner.bundle.vaults;
  const ownerAccess = { vaultId: ownerVault.id, keyVersion: 1, wrappedKey: ownerVault.master };
  expect(
    await ownerDb.createWorkspace(owner.bundle.id, {
      id: workspaceId,
      ownerId: owner.bundle.id,
      metadata: ownerVault.master,
      access: ownerAccess,
    }),
  ).toBe(true);

  const invite1 = {
    id: crypto.randomUUID(),
    workspaceId,
    tokenHash: crypto.randomUUID(),
    encryptedKey: ownerVault.master,
    expiresAt: Date.now() + 60_000,
    role: "editor" as const,
  };
  const invite2 = {
    id: crypto.randomUUID(),
    workspaceId,
    tokenHash: crypto.randomUUID(),
    encryptedKey: ownerVault.master,
    expiresAt: Date.now() + 60_000,
    role: "viewer" as const,
  };
  await ownerDb.addInvitation(invite1, 1, owner.bundle.id);
  await ownerDb.addInvitation(invite2, 1, owner.bundle.id);

  const membership1 = crypto.randomUUID();
  const membership2 = crypto.randomUUID();
  const memberAccess1 = {
    vaultId: member.bundle.vaults[0].id,
    keyVersion: 1,
    membershipId: membership1,
    wrappedKey: member.bundle.vaults[0].master,
  };
  const memberAccess2 = {
    vaultId: secondMember.bundle.vaults[0].id,
    keyVersion: 1,
    membershipId: membership2,
    wrappedKey: secondMember.bundle.vaults[0].master,
  };
  expect(
    await memberDb.joinWorkspace(member.bundle.id, invite1.id, invite1.tokenHash, {
      membershipId: membership1,
      access: memberAccess1,
      keyVersion: 1,
    }),
  ).toBe(true);
  expect(
    await secondDb.joinWorkspace(secondMember.bundle.id, invite2.id, invite2.tokenHash, {
      membershipId: membership2,
      access: memberAccess2,
      keyVersion: 1,
    }),
  ).toBe(true);

  return {
    owner,
    member,
    secondMember,
    ownerDb,
    memberDb,
    secondDb,
    workspaceId,
    ownerAccess,
    membership1,
    membership2,
    memberAccess1,
  };
}

it("commits a shared rotation exactly once and keeps per-device grants available for retries", async () => {
  const f = await setupSharedFixture();
  const ownerId = f.owner.bundle.id;
  const recipients = await f.ownerDb.listWorkspaceRecipients(ownerId, f.workspaceId);
  expect(recipients.map(({ deviceId }) => deviceId).toSorted()).toStrictEqual(
    [f.owner.deviceId, f.member.deviceId].toSorted(),
  );
  expect(await f.memberDb.listWorkspaceRecipients(f.member.bundle.id, f.workspaceId)).toStrictEqual(
    [],
  );
  const history = makeHistorySegment(f.workspaceId, 1);
  const rotation = makeRotation(f, recipients, history);
  const rotate = (input: RotateWorkspaceMembersInput = rotation) =>
    f.ownerDb.rotateWorkspaceMembers(ownerId, f.workspaceId, input);

  expect(
    await rotate({ ...rotation, removedMembershipIds: recipients.map((r) => r.membershipId) }),
  ).toBe("conflict");
  expect(await rotate({ ...rotation, removedMembershipIds: [crypto.randomUUID()] })).toBe(
    "conflict",
  );
  expect(await rotate({ ...rotation, baseVersion: 99 })).toBe("conflict");
  expect(await rotate({ ...rotation, baseMetadata: null })).toBe("conflict");
  expect(await rotate({ ...rotation, grants: [] })).toBe("conflict");
  expect(await rotate({ ...rotation, checkpoint: { ...rotation.checkpoint, members: [] } })).toBe(
    "conflict",
  );
  expect(
    await rotate({
      ...rotation,
      grants: rotation.grants.map((grant) => ({ ...grant, targetKeyFingerprint: "Z".repeat(43) })),
    }),
  ).toBe("conflict");
  expect(
    await rotate({
      ...rotation,
      checkpoint: {
        ...rotation.checkpoint,
        members: [
          ...rotation.checkpoint.members,
          { membershipId: f.membership2, userId: f.secondMember.bundle.id, role: "viewer" },
        ],
      },
    }),
  ).toBe("conflict");

  expect((await Promise.all([rotate(), rotate()])).toSorted()).toStrictEqual([
    "committed",
    "replayed",
  ]);
  expect(await rotate()).toBe("replayed");
  expect(await rotate({ ...rotation, requestDigest: "Z".repeat(43) })).toBe("conflict");
  expect(await f.secondDb.vault(f.secondMember.bundle.id, f.workspaceId)).toBeUndefined();

  for (const [repository, account] of [
    [f.ownerDb, f.owner],
    [f.memberDb, f.member],
  ] as const) {
    const list = await repository.listWorkspaces(account.bundle.id);
    const entry = list.find((w) => w.id === f.workspaceId);
    expect(entry).toMatchObject({ grantRequired: true, keyVersion: 2 });
    expect(entry?.access).toBeUndefined();
    expect(
      await repository.workspaceCheckpointAt(account.bundle.id, f.workspaceId, 2),
    ).toStrictEqual(rotation.checkpoint);
    const grant = rotation.grants.find((g) => g.targetDeviceId === account.deviceId);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(
        await repository.claimWorkspaceKeyGrant(account.bundle.id, account.deviceId, f.workspaceId),
      ).toStrictEqual({ ...grant, checkpoint: rotation.checkpoint });
    }
  }
  expect(
    await f.secondDb.claimWorkspaceKeyGrant(
      f.secondMember.bundle.id,
      f.secondMember.deviceId,
      f.workspaceId,
    ),
  ).toBeUndefined();

  expect(
    await f.secondDb.workspaceCheckpointAt(f.secondMember.bundle.id, f.workspaceId, 2),
  ).toBeUndefined();

  // The legacy sharing stop cannot silently replace the device-only format.
  expect(
    await f.ownerDb.stopSharing(
      ownerId,
      {
        id: f.workspaceId,
        ownerId,
        keyVersion: 3,
        access: f.ownerAccess,
        metadata: history.envelope,
        history: {
          ...makeHistorySegment(f.workspaceId, 2),
          previous: history.head,
          keyVersions: [2],
        },
      },
      2,
    ),
  ).toBe(false);
  const invitation = await f.ownerDb.addInvitation(
    {
      id: crypto.randomUUID(),
      workspaceId: f.workspaceId,
      tokenHash: crypto.randomUUID(),
      encryptedKey: f.ownerAccess.wrappedKey,
      expiresAt: Date.now() + 60_000,
      role: "editor",
    },
    2,
    ownerId,
    history.head.digest,
  );
  expect(invitation.meta.changes).toBe(0);
});

it("pauses writes when a recipient device is revoked without removing the member", async () => {
  const f = await setupSharedFixture();
  const extraDeviceId = crypto.randomUUID();
  const db = database(d1);
  await f.memberDb.addDevice({
    id: extraDeviceId,
    userId: f.member.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "secondary device",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  await db
    .update(schema.devices)
    .set({
      status: "approved",
      approvedAt: Date.now(),
      approvedByDeviceId: f.member.deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: "H".repeat(43),
    })
    .where(eq(schema.devices.id, extraDeviceId));

  const recipients = await f.ownerDb.listWorkspaceRecipients(f.owner.bundle.id, f.workspaceId);
  expect(recipients).toHaveLength(3);
  const history = makeHistorySegment(f.workspaceId, 1, "J");
  expect(
    await f.ownerDb.rotateWorkspaceMembers(
      f.owner.bundle.id,
      f.workspaceId,
      makeRotation(f, recipients, history),
    ),
  ).toBe("committed");

  expect(
    await f.memberDb.claimWorkspaceKeyGrant(f.member.bundle.id, extraDeviceId, f.workspaceId),
  ).toBeUndefined();
  const rename = () =>
    f.ownerDb.renameWorkspace(f.owner.bundle.id, f.workspaceId, {
      keyVersion: 2,
      metadata: history.envelope,
    });
  const [personal] = f.member.bundle.vaults;
  const renamePersonal = () =>
    f.memberDb.renameWorkspace(f.member.bundle.id, personal.id, {
      keyVersion: 1,
      metadata: personal.master,
    });
  expect(await renamePersonal()).toBe(true);
  expect(await rename()).toBe(true);
  expect(await f.memberDb.changeDevice(f.member.bundle.id, extraDeviceId, "revoke")).toBe(true);
  expect(await rename()).toBe(false);
  expect(await renamePersonal()).toBe(true);
  const grants = await db
    .select()
    .from(schema.workspaceKeyGrants)
    .where(eq(schema.workspaceKeyGrants.workspaceId, f.workspaceId));
  expect(grants.map(({ targetDeviceId }) => targetDeviceId).toSorted()).toStrictEqual(
    [f.owner.deviceId, f.member.deviceId].toSorted(),
  );
  expect(
    await f.memberDb.claimWorkspaceKeyGrant(f.member.bundle.id, f.member.deviceId, f.workspaceId),
  ).toBeDefined();
});

it("pauses writes on recovery revocation and resumes after rotation following departure", async () => {
  const f = await setupSharedFixture();
  const db = database(d1);
  const recipients = await f.ownerDb.listWorkspaceRecipients(f.owner.bundle.id, f.workspaceId);
  const history = makeHistorySegment(f.workspaceId, 1, "J");
  expect(
    await f.ownerDb.rotateWorkspaceMembers(
      f.owner.bundle.id,
      f.workspaceId,
      makeRotation(f, recipients, history),
    ),
  ).toBe("committed");
  const recoveryDeviceId = crypto.randomUUID();
  const recoverySessionHash = crypto.randomUUID();
  await f.memberDb.addDevice({
    id: recoveryDeviceId,
    userId: f.member.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "recovery device",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  await db.insert(schema.sessions).values({
    id: recoverySessionHash,
    userId: f.member.bundle.id,
    deviceId: recoveryDeviceId,
    expiresAt: Date.now() + 60_000,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  });
  const recoveryRepo = new D1AccountRepository(d1, recoverySessionHash, 60_000);
  expect(
    await recoveryRepo.recoverPendingDevice(f.member.bundle.id, recoveryDeviceId, {
      expectedAccessKeyVersion: 1,
      sessionId: recoverySessionHash,
      recentFor: 60_000,
      revokeOtherDevices: true,
    }),
  ).toBe(true);
  expect(
    (await f.ownerDb.listWorkspaces(f.owner.bundle.id)).find((w) => w.id === f.workspaceId),
  ).toMatchObject({ rotationPending: true, keyVersion: 2 });
  const remainingGrants = await db
    .select()
    .from(schema.workspaceKeyGrants)
    .where(eq(schema.workspaceKeyGrants.workspaceId, f.workspaceId));
  expect(remainingGrants.map(({ targetDeviceId }) => targetDeviceId)).toStrictEqual([
    f.owner.deviceId,
  ]);
  expect(await recoveryRepo.leaveWorkspace(f.member.bundle.id, f.workspaceId, f.membership1)).toBe(
    true,
  );
  expect(await recoveryRepo.leaveWorkspace(f.member.bundle.id, f.workspaceId, f.membership1)).toBe(
    false,
  );
  expect(
    (await f.ownerDb.listWorkspaces(f.owner.bundle.id)).find((w) => w.id === f.workspaceId),
  ).toMatchObject({ rotationPending: true, keyVersion: 2 });

  const nextHistory = {
    ...makeHistorySegment(f.workspaceId, 2, "K"),
    previous: history.head,
    keyVersions: [2],
  };
  const remaining = await f.ownerDb.listWorkspaceRecipients(f.owner.bundle.id, f.workspaceId);
  const next = makeRotation(f, remaining, nextHistory);
  const removedMembershipIds = [f.membership1];
  const candidate = {
    ...next,
    baseMetadata: history.envelope,
    removedMembershipIds,
    checkpoint: {
      ...next.checkpoint,
      removedMembershipIds,
      previousCheckpointDigest: history.head.digest,
    },
  };
  expect(
    await f.ownerDb.rotateWorkspaceMembers(f.owner.bundle.id, f.workspaceId, {
      ...candidate,
      removedMembershipIds: [crypto.randomUUID()],
    }),
  ).toBe("conflict");
  const ownerId = f.owner.bundle.id;
  const previous = await f.ownerDb.workspaceCheckpointAt(ownerId, f.workspaceId, 2);
  expect(previous?.keyVersion).toBe(2);
  expect(
    await f.ownerDb.rotateWorkspaceMembers(ownerId, f.workspaceId, {
      ...candidate,
      checkpoint: { ...candidate.checkpoint, previousCheckpointDigest: "Z".repeat(43) },
    }),
  ).toBe("conflict");
  const result = await f.ownerDb.rotateWorkspaceMembers(ownerId, f.workspaceId, candidate);
  expect(await f.ownerDb.workspaceCheckpointAt(ownerId, f.workspaceId, 2)).toStrictEqual(previous);
  expect(await f.ownerDb.workspaceCheckpointAt(ownerId, f.workspaceId, 3)).toStrictEqual(
    candidate.checkpoint,
  );
  expect(result).toBe("committed");
  const updated = await f.ownerDb.listWorkspaces(ownerId);
  const entry = updated.find((w) => w.id === f.workspaceId);
  expect(entry).toMatchObject({ keyVersion: 3, grantRequired: true });
  expect(entry?.rotationPending).toBeUndefined();
});

it("commits signed role changes with the key generation and retains member access", async () => {
  const f = await setupSharedFixture();
  const { ownerDb, memberDb, workspaceId, membership1 } = f;
  const ownerId = f.owner.bundle.id;
  const memberId = f.member.bundle.id;
  const deviceId = f.member.deviceId;
  const recipients = await ownerDb.listWorkspaceRecipients(ownerId, workspaceId);
  const history = makeHistorySegment(workspaceId, 1);
  const initial = makeRotation(f, recipients, history);
  expect(await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, initial)).toBe("committed");
  const changed = await ownerDb.changeWorkspaceRole(ownerId, workspaceId, membership1, "viewer");
  expect(changed).toBe(false);
  const viewerHistory = {
    ...makeHistorySegment(workspaceId, 2, "K"),
    previous: history.head,
    keyVersions: [2],
  };
  const viewer = makeRotation(f, withMemberRole(recipients, membership1, "viewer"), viewerHistory);
  const downgrade = {
    ...viewer,
    baseMetadata: history.envelope,
    removedMembershipIds: [],
    checkpoint: {
      ...viewer.checkpoint,
      removedMembershipIds: [],
      previousCheckpointDigest: initial.checkpointDigest,
    },
  };
  expect(
    await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, {
      ...downgrade,
      checkpoint: { ...downgrade.checkpoint, previousCheckpointDigest: "Z".repeat(43) },
    }),
  ).toBe("conflict");
  expect(await memberDb.vault(memberId, workspaceId)).toMatchObject({
    keyVersion: 2,
    writable: true,
  });
  expect(await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, downgrade)).toBe("committed");
  expect(await memberDb.vault(memberId, workspaceId)).toMatchObject({
    keyVersion: 3,
    writable: false,
  });
  const downgradeGrant = await memberDb.claimWorkspaceKeyGrant(memberId, deviceId, workspaceId);
  expect(downgradeGrant).toMatchObject({ checkpoint: downgrade.checkpoint });
  const editorHistory = {
    ...makeHistorySegment(workspaceId, 3, "L"),
    previous: viewerHistory.head,
    keyVersions: [3],
  };
  const editor = makeRotation(f, recipients, editorHistory);
  const upgrade = {
    ...editor,
    baseMetadata: viewerHistory.envelope,
    removedMembershipIds: [],
    checkpoint: {
      ...editor.checkpoint,
      removedMembershipIds: [],
      previousCheckpointDigest: downgrade.checkpointDigest,
    },
  };
  expect(await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, upgrade)).toBe("committed");
  expect(await memberDb.vault(memberId, workspaceId)).toMatchObject({
    keyVersion: 4,
    writable: true,
  });
  const upgradeGrant = await memberDb.claimWorkspaceKeyGrant(memberId, deviceId, workspaceId);
  expect(upgradeGrant).toMatchObject({ checkpoint: upgrade.checkpoint });
});

it("requires an owner checkpoint after personal recovery and invalidates progress when recipients change", async () => {
  const f = await setupSharedFixture();
  const { ownerDb, memberDb, owner, member, workspaceId } = f;
  const ownerId = owner.bundle.id;
  const userId = member.bundle.id;
  await ownerDb.startCompromise(ownerId);
  await memberDb.startCompromise(userId);
  expect((await ownerDb.compromiseStatus(ownerId))?.workspaces).toStrictEqual([
    { id: workspaceId, owner: true, keyVersion: 1, requiredKeyVersion: 2, complete: false },
  ]);
  expect(await ownerDb.compromiseStatus(userId)).toBeNull();
  const recipients = await ownerDb.listWorkspaceRecipients(ownerId, workspaceId);
  const history = makeHistorySegment(workspaceId, 1);
  const early = makeRotation(f, recipients, history);
  expect(await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, early)).toBe("committed");
  expect((await memberDb.compromiseStatus(userId))?.workspaces).toStrictEqual([
    { id: workspaceId, owner: false, keyVersion: 2, requiredKeyVersion: 2, complete: false },
  ]);
  const [notes, ...remaining] = member.bundle.vaults;
  const previous = "A".repeat(43);
  await memberDb.setRecoveryPublicKey(userId, previous);
  const replacement = {
    ...member.bundle,
    kdf: null,
    vaults: [{ ...notes, keyVersion: 2, previous: [notes] }, ...remaining],
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 2,
      recoveryVersion: 2,
      credentials: [],
      recovery: history.envelope,
    },
  };
  const next = await memberDb.updateKeys(userId, replacement, 1, {
    recoveryChange: { previous, next: "C".repeat(43) },
    nextAccessKeyVersion: 2,
    grants: [
      {
        id: crypto.randomUUID(),
        approverKind: "device",
        targetDeviceId: member.deviceId,
        approverDeviceId: member.deviceId,
        accessKeyVersion: 2,
        ephemeralPublicKey: pub,
        wrappedKey: history.envelope,
        signature: sig,
        createdAt: Date.now(),
      },
    ],
  });
  expect(next?.accessKeyVersion).toBe(2);
  expect(await memberDb.compromiseStatus(userId)).toMatchObject({
    personalComplete: true,
    workspaces: [{ id: workspaceId, keyVersion: 2, requiredKeyVersion: 3, complete: false }],
  });
  const rotation = makeRotation(f, recipients, {
    ...makeHistorySegment(workspaceId, 2, "H"),
    previous: history.head,
    keyVersions: [2],
  });
  const checkpoint = {
    ...rotation.checkpoint,
    previousCheckpointDigest: early.checkpointDigest,
    removedMembershipIds: [],
  };
  expect(
    await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, {
      ...rotation,
      baseMetadata: history.envelope,
      removedMembershipIds: [],
      checkpoint,
    }),
  ).toBe("committed");
  expect((await memberDb.compromiseStatus(userId))?.workspaces[0].complete).toBe(true);
  const replaceRecipients = (devices: WorkspaceRecipientDevice[]) =>
    database(d1)
      .update(schema.workspaces)
      .set({ lastRotationCheckpoint: { ...checkpoint, recipients: devices } })
      .where(eq(schema.workspaces.id, workspaceId));
  await replaceRecipients(recipients.map((r) => ({ ...r, deviceId: crypto.randomUUID() })));
  expect((await memberDb.compromiseStatus(userId))?.workspaces[0].complete).toBe(false);
  await replaceRecipients(recipients);
  expect((await memberDb.compromiseStatus(userId))?.workspaces[0].complete).toBe(true);
  await database(d1)
    .delete(schema.workspaceKeyGrants)
    .where(eq(schema.workspaceKeyGrants.targetDeviceId, owner.deviceId));
  expect((await memberDb.compromiseStatus(userId))?.workspaces[0].complete).toBe(false);
  expect(await memberDb.leaveWorkspace(userId, workspaceId, f.membership1)).toBe(true);
  expect((await memberDb.compromiseStatus(userId))?.workspaces[0]).toMatchObject({
    id: workspaceId,
    keyVersion: null,
    complete: false,
  });
});

it("atomically admits a returning device once and rejects stale credentials and expired offers", async () => {
  const f = await setupSharedFixture();
  const { ownerDb, memberDb, workspaceId, membership1 } = f;
  const ownerId = f.owner.bundle.id;
  const recipients = await ownerDb.listWorkspaceRecipients(ownerId, workspaceId);
  const returning = requireValue(recipients.find((r) => r.membershipId === membership1));
  const retained = recipients.filter((r) => r.membershipId !== membership1);
  const history = makeHistorySegment(workspaceId, 1);
  const initial = makeRotation(f, retained, history);
  initial.removedMembershipIds.push(membership1);
  const rotate = (input: RotateWorkspaceMembersInput) =>
    ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, input);
  expect(await rotate(initial)).toBe("committed");
  const request = (membershipId: string, expiresAt: number) => {
    const recipient = { ...returning, membershipId };
    const next = makeRotation(f, [...retained, recipient], {
      ...makeHistorySegment(workspaceId, 2, "K"),
      previous: history.head,
      keyVersions: [2],
    });
    next.removedMembershipIds.length = 0;
    next.baseMetadata = history.envelope;
    next.checkpoint.previousCheckpointDigest = initial.checkpointDigest;
    next.checkpoint.admission = {
      recipient,
      signature: sig,
      offer: {
        requestId: membershipId,
        nonce: crypto.randomUUID(),
        ownerId,
        ownerDeviceId: f.owner.deviceId,
        ownerKeyFingerprint: fp,
        role: recipient.role,
        workspaceId,
        previousCheckpointDigest: initial.checkpointDigest,
        expiresAt,
      },
    };
    return next;
  };
  const future = Date.now() + 60000;
  expect(await rotate(request(membership1, future))).toBe("conflict");
  expect(await rotate(request(crypto.randomUUID(), Date.now() - 1000))).toBe("conflict");
  expect(await memberDb.vault(returning.userId, workspaceId)).toBeUndefined();
  const valid = request(crypto.randomUUID(), future);
  expect(await rotate(valid)).toBe("committed");
  expect(await rotate(valid)).toBe("replayed");
  expect(await rotate(request(crypto.randomUUID(), future))).toBe("conflict");
  expect(await ownerDb.listWorkspaceRecipients(ownerId, workspaceId)).toContainEqual(
    valid.checkpoint.admission?.recipient,
  );
});

it("cleans up only the departing member's grants even if the session expires during leave", async () => {
  const f = await setupSharedFixture();
  const { ownerDb, memberDb, workspaceId, membership1 } = f;
  const ownerId = f.owner.bundle.id;
  const userId = f.member.bundle.id;
  const recipients = await ownerDb.listWorkspaceRecipients(ownerId, workspaceId);
  const rotation = makeRotation(f, recipients, makeHistorySegment(workspaceId, 1));
  expect(await ownerDb.rotateWorkspaceMembers(ownerId, workspaceId, rotation)).toBe("committed");
  const db = database(d1);
  const grants = async () =>
    (
      await db
        .select()
        .from(schema.workspaceKeyGrants)
        .where(eq(schema.workspaceKeyGrants.workspaceId, workspaceId))
    )
      .map((row) => row.targetUserId)
      .toSorted();
  const expired = new D1AccountRepository(d1, crypto.randomUUID());
  await expect(expired.leaveWorkspace(userId, workspaceId, membership1)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  expect(await grants()).toStrictEqual([ownerId, userId].toSorted());
  expect(
    await db.select().from(schema.workspaces).where(eq(schema.workspaces.id, workspaceId)).get(),
  ).toMatchObject({ rotationPending: false });

  // Advance the expiry boundary deterministically between the batch statements.
  await d1
    .prepare(`CREATE TRIGGER expire_during_leave AFTER UPDATE OF rotation_pending ON workspaces
    WHEN NEW.rotation_pending = 1 BEGIN
      UPDATE sessions SET expires_at = 0 WHERE user_id <> NEW.owner_id;
    END`)
    .run();
  try {
    expect(await memberDb.leaveWorkspace(userId, workspaceId, membership1)).toBe(true);
  } finally {
    await d1.prepare("DROP TRIGGER expire_during_leave").run();
  }
  await expect(memberDb.assertAuthorized(userId)).rejects.toThrow("SESSION_EXPIRED");
  expect(await grants()).toStrictEqual([ownerId]);
  expect(await ownerDb.listWorkspaces(ownerId)).toContainEqual(
    expect.objectContaining({ id: workspaceId, rotationPending: true }),
  );
});

it("binds recovery wraps to the committed workspace and atomically replaces them on owner reissue", async () => {
  const f = await setupSharedFixture();
  const { ownerDb, memberDb, owner, workspaceId } = f;
  const id = owner.bundle.id;
  const previous = "A".repeat(43);
  await ownerDb.setRecoveryPublicKey(id, previous);
  const recipients = await ownerDb.listWorkspaceRecipients(id, workspaceId);
  const history = makeHistorySegment(workspaceId, 1);
  const input = makeRotation(f, recipients, history);
  const wrap = {
    workspaceId,
    keyVersion: 2,
    recoveryVersion: 1,
    checkpointDigest: input.checkpointDigest,
    wrappedKey: history.envelope,
  };
  const rotate = (row: typeof wrap) =>
    ownerDb.rotateWorkspaceMembers(id, workspaceId, {
      ...input,
      recovery: { wrap: row, publicKey: previous },
    });
  expect(await rotate({ ...wrap, checkpointDigest: fp })).toBe("conflict");
  expect(await rotate({ ...wrap, recoveryVersion: 2 })).toBe("conflict");
  expect(await rotate(wrap)).toBe("committed");
  expect(await rotate(wrap)).toBe("replayed");
  expect(await memberDb.ownerRecoveryWraps(id)).toStrictEqual([]);
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([wrap]);

  const replacement = {
    ...wrap,
    recoveryVersion: 2,
    wrappedKey: { ...wrap.wrappedKey, data: "R".repeat(64) },
  };
  const [notes, ...remaining] = owner.bundle.vaults;
  const next = {
    ...owner.bundle,
    kdf: null,
    vaults: [{ ...notes, keyVersion: 2, previous: [notes] }, ...remaining],
    passkeyAccess: {
      v: 1 as const,
      keyVersion: 2,
      recoveryVersion: 2,
      credentials: [],
      recovery: history.envelope,
    },
  };
  const reissue = (workspaceRecovery: (typeof wrap)[]) =>
    ownerDb.updateKeys(id, next, 1, {
      recoveryChange: { previous, next: "C".repeat(43), workspaceRecovery },
      nextAccessKeyVersion: 2,
      grants: [
        {
          id: crypto.randomUUID(),
          approverKind: "device",
          targetDeviceId: owner.deviceId,
          approverDeviceId: owner.deviceId,
          accessKeyVersion: 2,
          ephemeralPublicKey: pub,
          wrappedKey: history.envelope,
          signature: sig,
          createdAt: Date.now(),
        },
      ],
    });
  expect(await reissue([])).toBeUndefined();
  expect(await reissue([{ ...replacement, keyVersion: 3 }])).toBeUndefined();
  expect(await reissue([{ ...replacement, wrappedKey: wrap.wrappedKey }])).toBeUndefined();
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([wrap]);
  await d1
    .prepare(`CREATE TRIGGER fail_rewrap BEFORE UPDATE ON workspace_recovery
    BEGIN SELECT RAISE(ABORT, 'rewrap failed'); END`)
    .run();
  onTestFinished(async () => {
    await d1.prepare("DROP TRIGGER IF EXISTS fail_rewrap").run();
  });
  await expect(reissue([replacement])).rejects.toThrow("rewrap failed");
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([wrap]);
  await d1.prepare("DROP TRIGGER fail_rewrap").run();
  expect((await reissue([replacement]))?.bundleVersion).toBe(2);
  expect((await ownerDb.getDeviceGrant(id, owner.deviceId))?.grant.accessKeyVersion).toBe(2);
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([replacement]);
  const later = makeRotation(f, recipients, {
    ...makeHistorySegment(workspaceId, 2, "H"),
    previous: history.head,
    keyVersions: [2],
  });
  later.removedMembershipIds.length = 0;
  later.baseMetadata = history.envelope;
  later.checkpoint.previousCheckpointDigest = input.checkpointDigest;
  expect(await ownerDb.rotateWorkspaceMembers(id, workspaceId, later)).toBe("conflict");
  const newer = {
    ...replacement,
    keyVersion: 3,
    checkpointDigest: later.checkpointDigest,
    wrappedKey: later.history.envelope,
  };
  const reset = { ...later, checkpoint: { ...later.checkpoint, ownerReset: true as const } };
  expect(await ownerDb.rotateWorkspaceMembers(id, workspaceId, reset)).toBe("conflict");
  expect(
    await ownerDb.rotateWorkspaceMembers(id, workspaceId, {
      ...reset,
      recovery: { wrap: newer, publicKey: "C".repeat(43) },
    }),
  ).toBe("conflict");
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([replacement]);
  expect(
    await ownerDb.rotateWorkspaceMembers(id, workspaceId, {
      ...later,
      recovery: { wrap: newer, publicKey: "C".repeat(43) },
    }),
  ).toBe("committed");
  expect(await ownerDb.ownerRecoveryWraps(id)).toStrictEqual([newer]);
});

function withMemberRole<T extends { membershipId: string; role: string }>(
  recipients: readonly T[],
  membershipId: string,
  role: T["role"],
): T[] {
  return recipients.map((recipient) =>
    recipient.membershipId === membershipId ? { ...recipient, role } : recipient,
  );
}
