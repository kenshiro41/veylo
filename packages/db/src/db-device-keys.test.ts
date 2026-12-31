import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { type DeviceKeyGrant, type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { accounts, mutation, register, rotation, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository, D1ItemRepository, database, eq, schema } from "./index";

registerFixtureHooks();

const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
const pub = "A".repeat(64);
const fp = "B".repeat(43);
const sig = "C".repeat(86);

function makeGrant(
  targetDeviceId: string,
  approverDeviceId: string,
  accessKeyVersion = 1,
): DeviceKeyGrant {
  return {
    id: crypto.randomUUID(),
    targetDeviceId,
    approverDeviceId,
    approverKind: "device",
    accessKeyVersion,
    ephemeralPublicKey: pub,
    wrappedKey: envelope,
    signature: sig,
    createdAt: Date.now(),
  };
}

it("enrolls device keys once and approves or rejects pending devices atomically with grants", async () => {
  const user = await register();
  const db = new D1AccountRepository(d1, user.sessionHash, 300_000);
  expect(await db.deviceByTokenHash(user.deviceHash)).toMatchObject({ id: user.deviceId });
  expect(await db.devicesByTokenHashes([])).toStrictEqual([]);
  const otherUser = await register();
  const matched = await db.devicesByTokenHashes([user.deviceHash, otherUser.deviceHash]);
  expect(matched.map((entry) => entry.id).toSorted()).toStrictEqual(
    [user.deviceId, otherUser.deviceId].toSorted(),
  );
  expect(
    await db.enrollDeviceKey(user.bundle.id, user.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(true);
  expect(
    await db.enrollDeviceKey(user.bundle.id, user.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(false);

  const pendingId = crypto.randomUUID();
  const pendingFp = "D".repeat(43);
  await accounts.addDevice({
    id: pendingId,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "phone",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: pendingFp,
  });

  const pendingSession = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: pendingSession,
      userId: user.bundle.id,
      deviceId: pendingId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );
  expect(
    await db.addPendingChallenge({
      id: crypto.randomUUID(),
      challenge: "c1",
      purpose: "device-recover",
      userId: user.bundle.id,
      sessionId: pendingSession,
      deviceId: pendingId,
      expiresAt: Date.now() + 60_000,
    }),
  ).toBe(true);

  const grant = makeGrant(pendingId, user.deviceId, 1);
  expect(
    await db.approveDevice(user.bundle.id, pendingId, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: "X".repeat(43),
      expectedAccessKeyVersion: 1,
      grant,
    }),
  ).toBe(false);
  expect(await db.hasDeviceGrant(user.bundle.id, pendingId)).toBe(false);

  expect(
    await db.approveDevice(user.bundle.id, pendingId, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: pendingFp,
      expectedAccessKeyVersion: 1,
      grant,
    }),
  ).toBe(true);
  expect(await db.hasDeviceGrant(user.bundle.id, pendingId)).toBe(true);
  expect(await db.getDeviceGrant(user.bundle.id, pendingId)).toMatchObject({
    grant: { id: grant.id, accessKeyVersion: 1 },
    approverSignPublicKey: pub,
    targetSignPublicKey: pub,
  });

  const renewal = {
    approverDeviceId: user.deviceId,
    targetKeyFingerprint: pendingFp,
    expectedAccessKeyVersion: 1,
    grant: makeGrant(pendingId, user.deviceId),
  };
  expect(await db.approveDevice(user.bundle.id, pendingId, renewal)).toBe(false);
  expect(await db.getDeviceGrant(user.bundle.id, pendingId)).toMatchObject({
    grant: { id: grant.id },
  });
  expect(
    await db.approveDevice(user.bundle.id, pendingId, { ...renewal, renewApproval: true }),
  ).toBe(true);
  expect(await db.getDeviceGrant(user.bundle.id, pendingId)).toMatchObject({
    grant: { id: renewal.grant.id },
  });

  expect(await db.changeDevice(user.bundle.id, pendingId, "revoke")).toBe(true);
  expect(
    await db.approveDevice(user.bundle.id, pendingId, { ...renewal, renewApproval: true }),
  ).toBe(false);
  expect(await db.hasDeviceGrant(user.bundle.id, pendingId)).toBe(false);
  expect(await db.session(pendingSession)).toBeUndefined();

  const rejectedId = crypto.randomUUID();
  await accounts.addDevice({
    id: rejectedId,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "stranger",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  const rejSession = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: null, encryptPublicKey: null },
      id: rejSession,
      userId: user.bundle.id,
      deviceId: rejectedId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );
  await database(d1)
    .insert(schema.deviceKeyGrants)
    .values({ ...makeGrant(rejectedId, user.deviceId, 1), userId: user.bundle.id });
  expect(await db.rejectDevice(user.bundle.id, rejectedId)).toBe(true);
  expect((await db.deviceById(user.bundle.id, rejectedId))?.status).toBe("rejected");
  expect(await db.session(rejSession)).toBeUndefined();
  expect(
    await database(d1)
      .select()
      .from(schema.deviceKeyGrants)
      .where(eq(schema.deviceKeyGrants.targetDeviceId, rejectedId))
      .all(),
  ).toStrictEqual([]);
});

it("recovers a pending device atomically with recent auth and rotates VAK grants on CAS", async () => {
  const user = await register();
  const db = new D1AccountRepository(d1, user.sessionHash, 300_000);
  expect(await db.setRecoveryPublicKey(user.bundle.id, fp)).toBe(true);
  expect(await db.setRecoveryPublicKey(user.bundle.id, "Z".repeat(43))).toBe(false);

  const recDevice = crypto.randomUUID();
  await accounts.addDevice({
    id: recDevice,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "replacement",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const recSession = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: recSession,
      userId: user.bundle.id,
      deviceId: recDevice,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now() - 400_000,
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );

  expect(
    await accounts.recoverPendingDevice(user.bundle.id, recDevice, {
      expectedAccessKeyVersion: 1,
      sessionId: recSession,
      recentFor: 300_000,
      revokeOtherDevices: true,
    }),
  ).toBe(false);
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.status).toBe("approved");

  await database(d1)
    .update(schema.sessions)
    .set({ reauthAt: Date.now() })
    .where(eq(schema.sessions.id, recSession));

  expect(
    await accounts.recoverPendingDevice(user.bundle.id, recDevice, {
      expectedAccessKeyVersion: 1,
      sessionId: recSession,
      recentFor: 300_000,
      revokeOtherDevices: true,
    }),
  ).toBe(true);
  expect((await accounts.deviceById(user.bundle.id, recDevice))?.status).toBe("approved");
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.status).toBe("revoked");
  expect(await accounts.session(user.sessionHash)).toBeUndefined();

  const recDb = new D1AccountRepository(d1, recSession, 300_000);
  expect((await recDb.securityEvents(user.bundle.id)).map((event) => event.kind)).toStrictEqual([
    "device_revoked",
    "recovery",
    "login",
    "recovery_changed",
    "login",
    "passkey_added",
  ]);
  expect(await db.securityEvents(user.bundle.id)).toStrictEqual([]);
  const v1Grant = makeGrant(recDevice, recDevice, 1);
  expect(await recDb.upsertSelfGrant(user.bundle.id, recDevice, v1Grant)).toBe(true);

  const nextBundle = v.parse(keyBundleSchema, {
    ...user.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 2, recovery: envelope, credentials: [] },
  });
  const v2Grant = makeGrant(recDevice, recDevice, 2);
  expect(
    await recDb.updateKeys(user.bundle.id, nextBundle, 99, {
      nextAccessKeyVersion: 2,
      grants: [v2Grant],
    }),
  ).toBeUndefined();
  expect((await recDb.getDeviceGrant(user.bundle.id, recDevice))?.grant.accessKeyVersion).toBe(1);

  expect(
    await recDb.updateKeys(user.bundle.id, nextBundle, 1, {
      nextAccessKeyVersion: 2,
      grants: [v2Grant],
    }),
  ).toMatchObject({ accessKeyVersion: 2, bundleVersion: 2 });
  expect((await recDb.getDeviceGrant(user.bundle.id, recDevice))?.grant.accessKeyVersion).toBe(2);
  expect(
    (await recDb.listDevices(user.bundle.id)).find((d) => d.id === recDevice)?.sessionCount,
  ).toBe(1);
  expect(await recDb.listPasskeys(user.bundle.id)).toHaveLength(1);
});

it("enforces SQL guards and atomic cleanup on grant lookup, approval, revocation, recovery, and key rotation", async () => {
  const user = await register();
  const db = new D1AccountRepository(d1, user.sessionHash, 300_000);
  await db.enrollDeviceKey(user.bundle.id, user.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });

  // 1. Revoking an approved device with zero active sessions still deletes its device_key_grants row atomically.
  const dev2 = crypto.randomUUID();
  await accounts.addDevice({
    id: dev2,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "sessionless-approved",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  expect(
    await db.approveDevice(user.bundle.id, dev2, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(dev2, user.deviceId, 1),
    }),
  ).toBe(true);
  expect(await db.hasDeviceGrant(user.bundle.id, dev2)).toBe(true);
  expect(await db.changeDevice(user.bundle.id, dev2, "revoke")).toBe(true);
  expect(await db.hasDeviceGrant(user.bundle.id, dev2)).toBe(false);
  expect(await db.getDeviceGrant(user.bundle.id, dev2)).toBeUndefined();

  // 2. getDeviceGrant requires approved target + valid session, and filters unapproved approvers from approverSignPublicKey.
  const pendingApprover = crypto.randomUUID();
  await accounts.addDevice({
    id: pendingApprover,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "never-approved",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const dev3 = crypto.randomUUID();
  await accounts.addDevice({
    id: dev3,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "dev3",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  expect(
    await db.approveDevice(user.bundle.id, dev3, {
      approverDeviceId: pendingApprover,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(dev3, pendingApprover, 1),
    }),
  ).toBe(false);
  expect(
    await db.approveDevice(user.bundle.id, dev3, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(dev3, dev2, 1),
    }),
  ).toBe(false);
  expect(
    await db.approveDevice(user.bundle.id, dev3, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(dev3, user.deviceId, 1),
    }),
  ).toBe(true);

  const unauthDb = new D1AccountRepository(d1, "missing-session-hash", 300_000);
  expect(await unauthDb.getDeviceGrant(user.bundle.id, dev3)).toBeUndefined();
  await database(d1)
    .update(schema.deviceKeyGrants)
    .set({ approverDeviceId: pendingApprover })
    .where(eq(schema.deviceKeyGrants.targetDeviceId, dev3));
  expect((await db.getDeviceGrant(user.bundle.id, dev3))?.approverSignPublicKey).toBeNull();

  // 3. updateKeys fails atomically if a grant targets a revoked device or omits an approved key-enrolled device.
  const nextBundle = v.parse(keyBundleSchema, {
    ...user.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 2, recovery: envelope, credentials: [] },
  });
  expect(
    await db.updateKeys(user.bundle.id, nextBundle, 1, {
      nextAccessKeyVersion: 2,
      grants: [makeGrant(user.deviceId, user.deviceId, 2)],
    }),
  ).toBeUndefined();
  expect(
    await db.updateKeys(user.bundle.id, nextBundle, 1, {
      nextAccessKeyVersion: 2,
      grants: [
        makeGrant(user.deviceId, user.deviceId, 2),
        makeGrant(dev3, user.deviceId, 2),
        makeGrant(dev2, user.deviceId, 2),
      ],
    }),
  ).toBeUndefined();
  expect((await db.account(user.bundle.id))?.accessKeyVersion).toBe(1);
  expect((await db.getDeviceGrant(user.bundle.id, user.deviceId))?.grant).toBeUndefined();

  // 4. recoverPendingDevice with stale accessKeyVersion in grant aborts BOTH revocation and approval.
  const recDev = crypto.randomUUID();
  await accounts.addDevice({
    id: recDev,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "rec-dev",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const recSess = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: recSess,
      userId: user.bundle.id,
      deviceId: recDev,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );
  const staleRecGrant: DeviceKeyGrant = {
    ...makeGrant(recDev, recDev, 99),
    approverKind: "recovery",
  };
  expect(
    await accounts.recoverPendingDevice(user.bundle.id, recDev, {
      expectedAccessKeyVersion: 1,
      sessionId: recSess,
      recentFor: 300_000,
      revokeOtherDevices: true,
      grant: staleRecGrant,
    }),
  ).toBe(false);
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.status).toBe("approved");
  expect((await accounts.deviceById(user.bundle.id, recDev))?.status).toBe("pending");

  const validRecGrant: DeviceKeyGrant = {
    ...makeGrant(recDev, recDev, 1),
    approverKind: "recovery",
  };
  expect(
    await accounts.recoverPendingDevice(user.bundle.id, recDev, {
      expectedAccessKeyVersion: 1,
      sessionId: recSess,
      recentFor: 300_000,
      revokeOtherDevices: true,
      grant: validRecGrant,
    }),
  ).toBe(true);
  const recDb = new D1AccountRepository(d1, recSess, 300_000);
  expect((await recDb.getDeviceGrant(user.bundle.id, recDev))?.grant.id).toBe(validRecGrant.id);
});

async function setupSyncedAccountForRotation() {
  const userId = crypto.randomUUID();
  const personalVaultId = crypto.randomUUID();
  const dev1 = crypto.randomUUID();
  const session1 = crypto.randomUUID();
  const syncedBundle = v.parse(keyBundleSchema, {
    v: 1,
    id: userId,
    kdf: null,
    vaults: [
      {
        id: personalVaultId,
        kind: "notes",
        keyVersion: 1,
        previous: [],
        master: envelope,
        recovery: envelope,
      },
    ],
    passkeyAccess: { v: 1, keyVersion: 1, recovery: envelope, credentials: [] },
  });
  await accounts.register({
    bundle: syncedBundle,
    deviceId: dev1,
    deviceHash: crypto.randomUUID(),
    name: "dev1",
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
    accessKeyVersion: 1,
    deviceGrant: makeGrant(dev1, dev1, 1),
    sessionHash: session1,
    expiresAt: Date.now() + 600_000,
    credential: {
      id: crypto.randomUUID(),
      publicKey: "AAAA",
      counter: 0,
      transports: ["internal"],
    },
  });
  return { userId, personalVaultId, dev1, session1, syncedBundle };
}

async function addApprovedDevice(
  db: D1AccountRepository,
  userId: string,
  approverDeviceId: string,
  name: string,
) {
  const deviceId = crypto.randomUUID();
  const sessionHash = crypto.randomUUID();
  await accounts.addDevice({
    id: deviceId,
    userId,
    tokenHash: crypto.randomUUID(),
    name,
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: sessionHash,
      userId,
      deviceId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    (await db.listPasskeys(userId))[0].id,
    "pending",
  );
  expect(
    await db.approveDevice(userId, deviceId, {
      approverDeviceId,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(deviceId, approverDeviceId, 1),
    }),
  ).toBe(true);
  return { deviceId, sessionHash };
}

function buildRotatedBundle(bundle: KeyBundle, vaultVersion: number, accessKeyVersion: number) {
  const vault = bundle.vaults[0];
  return v.parse(keyBundleSchema, {
    ...bundle,
    vaults: [
      {
        ...vault,
        keyVersion: vaultVersion,
        previous: Array.from({ length: vaultVersion - 1 }, (_, i) => ({
          keyVersion: i + 1,
          master: envelope,
          recovery: envelope,
        })),
      },
    ],
    passkeyAccess: { v: 1, keyVersion: accessKeyVersion, recovery: envelope, credentials: [] },
  });
}

it("rejects rollback and skipped personal key generations at the D1 commit boundary", async () => {
  const { userId, personalVaultId, dev1, session1, syncedBundle } =
    await setupSyncedAccountForRotation();
  const db = new D1AccountRepository(d1, session1, 300_000);
  const current = buildRotatedBundle(syncedBundle, 2, 2);
  const committed = await db.updateKeys(userId, current, 1, {
    nextAccessKeyVersion: 2,
    grants: [makeGrant(dev1, dev1, 2)],
  });
  expect(committed).toMatchObject({ bundleVersion: 2, accessKeyVersion: 2 });
  const originalGrant = await db.getDeviceGrant(userId, dev1);
  const nextOptions = { nextAccessKeyVersion: 3, grants: [makeGrant(dev1, dev1, 3)] };
  for (const version of [1, 4]) {
    const rejected = buildRotatedBundle(current, version, 3);
    expect(await db.updateKeys(userId, rejected, 2, nextOptions)).toBeUndefined();
  }
  const next = buildRotatedBundle(current, 3, 3);
  expect(await db.updateKeys(userId, next, 2, { nextAccessKeyVersion: 3 })).toBeUndefined();
  expect(
    await db.updateKeys(userId, next, 2, {
      ...nextOptions,
      grants: [makeGrant(dev1, dev1, 2)],
    }),
  ).toBeUndefined();
  expect(await db.updateKeys(userId, current, 2, nextOptions)).toBeUndefined();
  expect(
    (await d1.prepare("update users set access_key_version = ? where id = ?").bind(1, userId).run())
      .meta.changes,
  ).toBe(0);
  expect(await db.account(userId)).toStrictEqual(committed);
  expect((await db.vault(userId, personalVaultId))?.keyVersion).toBe(2);
  expect(await db.getDeviceGrant(userId, dev1)).toStrictEqual(originalGrant);
});

it("synchronizes vault projections, grant lifecycle, item/attachment guards, and VAK-only updates on rotation", async () => {
  const { userId, personalVaultId, dev1, session1, syncedBundle } =
    await setupSyncedAccountForRotation();
  const db1 = new D1AccountRepository(d1, session1, 300_000);
  const dev2 = await addApprovedDevice(db1, userId, dev1, "dev2");
  const devRevoked = await addApprovedDevice(db1, userId, dev1, "devRevoked");
  expect(await db1.changeDevice(userId, devRevoked.deviceId, "revoke")).toBe(true);

  const workspaceId = crypto.randomUUID();
  await db1.createWorkspace(userId, {
    id: workspaceId,
    ownerId: userId,
    metadata: envelope,
    access: { vaultId: personalVaultId, keyVersion: 1, wrappedKey: envelope },
  });

  const rotatedV2 = buildRotatedBundle(syncedBundle, 2, 2);
  expect(await db1.updateKeys(userId, buildRotatedBundle(syncedBundle, 2, 1), 1)).toBeUndefined();
  expect((await db1.vault(userId, personalVaultId))?.keyVersion).toBe(1);
  expect(
    await db1.updateKeys(userId, rotatedV2, 1, {
      nextAccessKeyVersion: 2,
      grants: [makeGrant(dev1, dev1, 2), makeGrant(dev2.deviceId, dev1, 2)],
    }),
  ).toMatchObject({ accessKeyVersion: 2, bundleVersion: 2 });

  expect((await db1.vault(userId, personalVaultId))?.keyVersion).toBe(2);
  expect((await db1.vault(userId, workspaceId))?.keyVersion).toBe(1);
  const projectedKeys = await database(d1)
    .select()
    .from(schema.vaultKeys)
    .where(eq(schema.vaultKeys.vaultId, personalVaultId))
    .all();
  expect(projectedKeys.map((row) => row.keyVersion).toSorted((a, b) => a - b)).toStrictEqual([
    1, 2,
  ]);

  const grants = await database(d1)
    .select()
    .from(schema.deviceKeyGrants)
    .where(eq(schema.deviceKeyGrants.userId, userId))
    .all();
  expect(
    grants
      .map((g) => `${g.targetDeviceId}:${g.accessKeyVersion}`)
      .toSorted((a, b) => a.localeCompare(b)),
  ).toStrictEqual([`${dev1}:2`, `${dev2.deviceId}:2`].toSorted((a, b) => a.localeCompare(b)));

  const db2 = new D1AccountRepository(d1, dev2.sessionHash, 300_000);
  expect((await db2.getDeviceGrant(userId, dev2.deviceId))?.grant.accessKeyVersion).toBe(2);
  expect(
    await new D1AccountRepository(d1, devRevoked.sessionHash, 300_000).getDeviceGrant(
      userId,
      devRevoked.deviceId,
    ),
  ).toBeUndefined();

  const itemRepo = new D1ItemRepository(d1, session1);
  await expect(itemRepo.push(userId, mutation(personalVaultId))).rejects.toThrow(
    "KEY_REFRESH_REQUIRED",
  );
  const v2Mut = mutation(personalVaultId);
  expect(
    await itemRepo.push(userId, { ...v2Mut, item: { ...v2Mut.item, keyVersion: 2 } }),
  ).toMatchObject({ ok: true });

  expect(
    (
      await db1.addAttachment(
        {
          id: crypto.randomUUID(),
          userId,
          vaultId: personalVaultId,
          objectKey: "k1",
          createdAt: 1,
        },
        1,
      )
    ).meta.changes,
  ).toBe(0);
  expect(
    (
      await db1.addAttachment(
        {
          id: crypto.randomUUID(),
          userId,
          vaultId: personalVaultId,
          objectKey: "k2",
          createdAt: 1,
        },
        2,
      )
    ).meta.changes,
  ).toBe(1);

  expect(await db1.upsertSelfGrant(userId, dev1, makeGrant(dev1, dev1, 1))).toBe(false);
  await database(d1)
    .update(schema.deviceKeyGrants)
    .set({ accessKeyVersion: 1 })
    .where(eq(schema.deviceKeyGrants.targetDeviceId, dev2.deviceId));
  expect(await db2.hasDeviceGrant(userId, dev2.deviceId)).toBe(false);
  expect(await db2.getDeviceGrant(userId, dev2.deviceId)).toBeUndefined();

  const vakOnlyV3 = buildRotatedBundle(syncedBundle, 2, 3);
  expect(
    await db1.updateKeys(userId, vakOnlyV3, 2, {
      nextAccessKeyVersion: 3,
      grants: [makeGrant(dev1, dev1, 3), makeGrant(dev2.deviceId, dev1, 3)],
    }),
  ).toMatchObject({ accessKeyVersion: 3, bundleVersion: 3 });
  expect((await db1.vault(userId, personalVaultId))?.keyVersion).toBe(2);
  expect((await db2.getDeviceGrant(userId, dev2.deviceId))?.grant.accessKeyVersion).toBe(3);
});

it("covers device lookup, unscoped/no-revoke approval/recovery, and key-update options branches", async () => {
  const user = await register();
  const db = new D1AccountRepository(d1, user.sessionHash, 300_000);
  expect(
    await db.enrollDeviceKey(user.bundle.id, user.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(true);
  expect(await db.approvedDevicesWithKeys(user.bundle.id)).toStrictEqual([
    {
      id: user.deviceId,
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    },
  ]);

  expect(await db.rejectDevice(user.bundle.id, user.deviceId)).toBe(false);

  const unkeyedPendingId = crypto.randomUUID();
  await accounts.addDevice({
    id: unkeyedPendingId,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "unkeyed-pending",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
  });
  expect(
    await accounts.approveDevice(user.bundle.id, unkeyedPendingId, {
      approverDeviceId: user.deviceId,
      targetKeyFingerprint: fp,
      expectedAccessKeyVersion: 1,
      grant: makeGrant(unkeyedPendingId, user.deviceId, 1),
    }),
  ).toBe(false);
  expect((await accounts.deviceById(user.bundle.id, unkeyedPendingId))?.status).toBe("pending");

  expect(
    await db.addPendingChallenge({
      id: crypto.randomUUID(),
      challenge: "c-miss",
      purpose: "device-recover",
      deviceId: user.deviceId,
      expiresAt: Date.now() + 60_000,
    }),
  ).toBe(false);

  const keepOtherDev = crypto.randomUUID();
  await accounts.addDevice({
    id: keepOtherDev,
    userId: user.bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "keep-other",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const keepSession = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: keepSession,
      userId: user.bundle.id,
      deviceId: keepOtherDev,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
    "pending",
  );
  expect(
    await accounts.recoverPendingDevice(user.bundle.id, keepOtherDev, {
      expectedAccessKeyVersion: 1,
      sessionId: keepSession,
      recentFor: 300_000,
      revokeOtherDevices: false,
      grant: makeGrant(crypto.randomUUID(), keepOtherDev, 1),
    }),
  ).toBe(false);
  expect(
    await accounts.recoverPendingDevice(user.bundle.id, keepOtherDev, {
      expectedAccessKeyVersion: 1,
      sessionId: keepSession,
      recentFor: 300_000,
      revokeOtherDevices: false,
    }),
  ).toBe(true);
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.status).toBe("approved");

  expect(
    await db.updateKeys(user.bundle.id, user.bundle, 1, {
      grants: [makeGrant(user.deviceId, user.deviceId, 1)],
    }),
  ).toMatchObject({ bundleVersion: 2, recoveryPublicKey: null });
});

async function createPendingDeviceWithSession(
  userId: string,
  credentialId: string,
  expiresAt = Date.now() + 600_000,
) {
  const devId = crypto.randomUUID();
  const sessId = crypto.randomUUID();
  await accounts.addDevice({
    id: devId,
    userId,
    tokenHash: crypto.randomUUID(),
    name: "pending-dev",
    status: "pending",
    createdAt: Date.now(),
    lastSeenAt: Date.now(),
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: sessId,
      userId,
      deviceId: devId,
      expiresAt,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    credentialId,
    "pending",
  );
  return { devId, sessId };
}

it("enforces challenge one-time consumption, purpose/expiry, session expiry, replay, and cross-user isolation on recovery", async () => {
  const userA = await register();
  const userB = await register();
  const dbA = new D1AccountRepository(d1, userA.sessionHash, 300_000);
  const dbB = new D1AccountRepository(d1, userB.sessionHash, 300_000);

  await dbA.enrollDeviceKey(userA.bundle.id, userA.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  await dbB.enrollDeviceKey(userB.bundle.id, userB.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  expect(
    await dbA.upsertSelfGrant(
      userA.bundle.id,
      userA.deviceId,
      makeGrant(userA.deviceId, userA.deviceId, 1),
    ),
  ).toBe(true);
  expect(
    await dbB.upsertSelfGrant(
      userB.bundle.id,
      userB.deviceId,
      makeGrant(userB.deviceId, userB.deviceId, 1),
    ),
  ).toBe(true);

  // Expired session cannot open a pending recovery challenge or complete recovery
  const expiredB = await createPendingDeviceWithSession(
    userB.bundle.id,
    userB.credential.id,
    Date.now() - 1000,
  );
  expect(
    await accounts.addPendingChallenge({
      id: crypto.randomUUID(),
      challenge: "c-exp-sess",
      purpose: "device-recover",
      userId: userB.bundle.id,
      sessionId: expiredB.sessId,
      deviceId: expiredB.devId,
      expiresAt: Date.now() + 60_000,
    }),
  ).toBe(false);
  expect(
    await accounts.recoverPendingDevice(userB.bundle.id, expiredB.devId, {
      expectedAccessKeyVersion: 1,
      sessionId: expiredB.sessId,
      recentFor: 300_000,
      revokeOtherDevices: true,
    }),
  ).toBe(false);
  expect((await accounts.deviceById(userB.bundle.id, userB.deviceId))?.status).toBe("approved");

  // Challenge purpose, expiry, and one-time replay guards
  const validB = await createPendingDeviceWithSession(userB.bundle.id, userB.credential.id);
  const otherPendingB = await createPendingDeviceWithSession(userB.bundle.id, userB.credential.id);
  const chHash = crypto.randomUUID();
  expect(
    await accounts.addPendingChallenge({
      id: chHash,
      challenge: "c-valid",
      purpose: "device-recover",
      userId: userB.bundle.id,
      sessionId: validB.sessId,
      deviceId: validB.devId,
      expiresAt: Date.now() + 60_000,
    }),
  ).toBe(true);
  expect(await accounts.consumeChallenge(chHash, "login")).toBeUndefined();
  expect((await accounts.consumeChallenge(chHash, "device-recover"))?.challenge).toBe("c-valid");
  expect(await accounts.consumeChallenge(chHash, "device-recover")).toBeUndefined();

  const expiredChHash = crypto.randomUUID();
  await database(d1)
    .insert(schema.challenges)
    .values({
      id: expiredChHash,
      challenge: "c-expired",
      purpose: "device-recover",
      userId: userB.bundle.id,
      sessionId: validB.sessId,
      deviceId: validB.devId,
      expiresAt: Date.now() - 1000,
    });
  expect(await accounts.consumeChallenge(expiredChHash, "device-recover")).toBeUndefined();

  // Cross-user isolation & full peer revocation (approved + other pending) for User B only
  const bGrant = { ...makeGrant(validB.devId, validB.devId, 1), approverKind: "recovery" as const };
  expect(
    await accounts.recoverPendingDevice(userB.bundle.id, validB.devId, {
      expectedAccessKeyVersion: 1,
      sessionId: validB.sessId,
      recentFor: 300_000,
      revokeOtherDevices: true,
      grant: bGrant,
    }),
  ).toBe(true);
  expect((await accounts.deviceById(userB.bundle.id, userB.deviceId))?.status).toBe("revoked");
  expect((await accounts.deviceById(userB.bundle.id, otherPendingB.devId))?.status).toBe("revoked");
  expect(await accounts.session(userB.sessionHash)).toBeUndefined();
  expect(await accounts.session(otherPendingB.sessId)).toBeUndefined();
  expect(await dbB.hasDeviceGrant(userB.bundle.id, userB.deviceId)).toBe(false);

  // User A remains completely untouched
  expect((await accounts.deviceById(userA.bundle.id, userA.deviceId))?.status).toBe("approved");
  expect(await accounts.session(userA.sessionHash)).toBeDefined();
  expect(await dbA.hasDeviceGrant(userA.bundle.id, userA.deviceId)).toBe(true);

  // Replay on already-approved device fails and leaves subsequent devices intact
  const thirdB = await addApprovedDevice(
    new D1AccountRepository(d1, validB.sessId, 300_000),
    userB.bundle.id,
    validB.devId,
    "third-b",
  );
  expect(
    await accounts.recoverPendingDevice(userB.bundle.id, validB.devId, {
      expectedAccessKeyVersion: 1,
      sessionId: validB.sessId,
      recentFor: 300_000,
      revokeOtherDevices: true,
      grant: bGrant,
    }),
  ).toBe(false);
  expect((await accounts.deviceById(userB.bundle.id, thirdB.deviceId))?.status).toBe("approved");
});

it("withholds device grants when session reauthentication has expired and restores access after reauth", async () => {
  const user = await register();
  const db = new D1AccountRepository(d1, user.sessionHash, 300_000);
  expect(
    await db.enrollDeviceKey(user.bundle.id, user.deviceId, {
      signPublicKey: pub,
      encryptPublicKey: pub,
      keyFingerprint: fp,
    }),
  ).toBe(true);
  const grant = makeGrant(user.deviceId, user.deviceId, 1);
  expect(await db.upsertSelfGrant(user.bundle.id, user.deviceId, grant)).toBe(true);
  expect((await db.getDeviceGrant(user.bundle.id, user.deviceId))?.grant.id).toBe(grant.id);

  await database(d1)
    .update(schema.sessions)
    .set({ reauthAt: Date.now() - 301_000 })
    .where(eq(schema.sessions.id, user.sessionHash));
  expect(await db.getDeviceGrant(user.bundle.id, user.deviceId)).toBeUndefined();

  const next = {
    ...rotation(user),
    enroll: false,
    keys: { signPublicKey: pub, encryptPublicKey: pub, keyFingerprint: fp },
  };
  expect(await db.rotateSession({ ...next, enroll: true })).toBe(false);
  expect(
    await db.rotateSession({ ...next, keys: { ...next.keys, keyFingerprint: "changed" } }),
  ).toBe(false);
  expect(await db.getDeviceGrant(user.bundle.id, user.deviceId)).toBeUndefined();
  expect(await db.rotateSession(next)).toBe(true);
  expect(await db.getDeviceGrant(user.bundle.id, user.deviceId)).toBeUndefined();
  const fresh = new D1AccountRepository(d1, next.nextId, 300_000);
  expect((await fresh.getDeviceGrant(user.bundle.id, user.deviceId))?.grant.id).toBe(grant.id);
});

it("blocks cross-tenant vault_keys overwrite, UUID oracle, concurrent recoveryPublicKey overwrite, and previous keyVersion overwrite", async () => {
  const userA = await register();
  const userB = await register();
  const dbA = new D1AccountRepository(d1, userA.sessionHash, 300_000);
  const vaultA = userA.bundle.vaults[0];
  const vaultB = userB.bundle.vaults[0];

  const [beforeB] = await database(d1)
    .select()
    .from(schema.vaultKeys)
    .where(eq(schema.vaultKeys.vaultId, vaultB.id))
    .all();
  expect(beforeB).toBeDefined();

  // Injecting another tenant's vault ID or a nonexistent UUID returns undefined identically (no overwrite, no 500 oracle)
  const tamperedEnvelope = { v: 1 as const, iv: "Z".repeat(16), data: "Z".repeat(64) };
  const foreignBundle = {
    ...userA.bundle,
    vaults: [
      ...userA.bundle.vaults,
      {
        ...vaultB,
        kind: "passwords" as const,
        master: tamperedEnvelope,
        recovery: tamperedEnvelope,
      },
    ],
  };
  expect(await dbA.updateKeys(userA.bundle.id, foreignBundle, 1)).toBeUndefined();

  const missingBundle = {
    ...userA.bundle,
    vaults: [
      ...userA.bundle.vaults,
      { ...vaultA, id: crypto.randomUUID(), kind: "passwords" as const },
    ],
  };
  expect(await dbA.updateKeys(userA.bundle.id, missingBundle, 1)).toBeUndefined();

  // Raw SQL trigger guard aborts both foreign and nonexistent vault IDs identically
  await expect(
    d1
      .prepare("UPDATE users SET bundle = ? WHERE id = ?")
      .bind(JSON.stringify(foreignBundle), userA.bundle.id)
      .run(),
  ).rejects.toThrow("VAULT_OWNERSHIP_MISMATCH");
  await expect(
    d1
      .prepare("UPDATE users SET bundle = ? WHERE id = ?")
      .bind(JSON.stringify(missingBundle), userA.bundle.id)
      .run(),
  ).rejects.toThrow("VAULT_OWNERSHIP_MISMATCH");

  const [afterB] = await database(d1)
    .select()
    .from(schema.vaultKeys)
    .where(eq(schema.vaultKeys.vaultId, vaultB.id))
    .all();
  expect(afterB).toStrictEqual(beforeB);

  // Raw SQL trigger guard aborts out-of-range or duplicate previous keyVersions without mutating bundle or vault_keys
  const beforeUserA = await dbA.account(userA.bundle.id);
  const prevSameVersionBundle = {
    ...userA.bundle,
    vaults: [
      {
        ...vaultA,
        previous: [
          {
            keyVersion: vaultA.keyVersion,
            master: tamperedEnvelope,
            recovery: tamperedEnvelope,
          },
        ],
      },
      ...userA.bundle.vaults.slice(1),
    ],
  };
  await expect(
    d1
      .prepare("UPDATE users SET bundle = ?, bundle_version = bundle_version + 1 WHERE id = ?")
      .bind(JSON.stringify(prevSameVersionBundle), userA.bundle.id)
      .run(),
  ).rejects.toThrow("INVALID_KEY_VERSION_HISTORY");

  const prevDuplicateBundle = {
    ...userA.bundle,
    vaults: [
      {
        ...vaultA,
        keyVersion: 2,
        previous: [
          { keyVersion: 1, master: vaultA.master, recovery: vaultA.recovery },
          { keyVersion: 1, master: tamperedEnvelope, recovery: tamperedEnvelope },
        ],
      },
      ...userA.bundle.vaults.slice(1),
    ],
  };
  await expect(
    d1
      .prepare("UPDATE users SET bundle = ?, bundle_version = bundle_version + 1 WHERE id = ?")
      .bind(JSON.stringify(prevDuplicateBundle), userA.bundle.id)
      .run(),
  ).rejects.toThrow("INVALID_KEY_VERSION_HISTORY");

  expect(await dbA.account(userA.bundle.id)).toStrictEqual(beforeUserA);
  const [afterA] = await database(d1)
    .select()
    .from(schema.vaultKeys)
    .where(eq(schema.vaultKeys.id, `${vaultA.id}:${vaultA.keyVersion}`))
    .all();
  expect(afterA.master).toStrictEqual(vaultA.master);
  expect(afterA.recovery).toStrictEqual(vaultA.recovery);

  // Concurrent setRecoveryPublicKey + updateKeys preserves the verified recoveryPublicKey
  expect(await dbA.setRecoveryPublicKey(userA.bundle.id, fp)).toBe(true);
  expect(await dbA.updateKeys(userA.bundle.id, userA.bundle, 1)).toMatchObject({
    bundleVersion: 2,
    recoveryPublicKey: fp,
  });
});

it("enforces D1 CAS atomicity and authorization on fenceKeyVersion against concurrent key updates", async () => {
  // 1. Fence wins: old updateKeys/grants/cleanup must not mutate bundle, accessKeyVersion, or grants.
  const userFence = await register();
  const dbFence = new D1AccountRepository(d1, userFence.sessionHash, 300_000);
  await dbFence.enrollDeviceKey(userFence.bundle.id, userFence.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const v1GrantFence = makeGrant(userFence.deviceId, userFence.deviceId, 1);
  expect(await dbFence.upsertSelfGrant(userFence.bundle.id, userFence.deviceId, v1GrantFence)).toBe(
    true,
  );

  const fenced = await dbFence.fenceKeyVersion(userFence.bundle.id, 1);
  expect(fenced).toMatchObject({
    id: userFence.bundle.id,
    bundleVersion: 2,
    accessKeyVersion: 1,
    bundle: userFence.bundle,
  });

  const nextBundleFence = v.parse(keyBundleSchema, {
    ...userFence.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 2, recovery: envelope, credentials: [] },
  });
  const v2GrantFence = makeGrant(userFence.deviceId, userFence.deviceId, 2);
  expect(
    await dbFence.updateKeys(userFence.bundle.id, nextBundleFence, 1, {
      nextAccessKeyVersion: 2,
      grants: [v2GrantFence],
    }),
  ).toBeUndefined();
  expect(await dbFence.account(userFence.bundle.id)).toMatchObject({
    bundleVersion: 2,
    accessKeyVersion: 1,
    bundle: userFence.bundle,
  });
  expect(
    (await dbFence.getDeviceGrant(userFence.bundle.id, userFence.deviceId))?.grant,
  ).toStrictEqual(v1GrantFence);

  // 2. Retrying the same fence(baseVersion=1) is idempotent and does not increment bundleVersion again.
  const retriedFence = await dbFence.fenceKeyVersion(userFence.bundle.id, 1);
  expect(retriedFence).toMatchObject({
    bundleVersion: 2,
    accessKeyVersion: 1,
    bundle: userFence.bundle,
  });

  // 3. Rotate wins: fence(baseVersion=1) returns the latest committed V2 bundle/version without incrementing.
  const userRotate = await register();
  const dbRotate = new D1AccountRepository(d1, userRotate.sessionHash, 300_000);
  await dbRotate.enrollDeviceKey(userRotate.bundle.id, userRotate.deviceId, {
    signPublicKey: pub,
    encryptPublicKey: pub,
    keyFingerprint: fp,
  });
  const v1GrantRotate = makeGrant(userRotate.deviceId, userRotate.deviceId, 1);
  expect(
    await dbRotate.upsertSelfGrant(userRotate.bundle.id, userRotate.deviceId, v1GrantRotate),
  ).toBe(true);
  const nextBundleRotate = v.parse(keyBundleSchema, {
    ...userRotate.bundle,
    kdf: null,
    passkeyAccess: { v: 1, keyVersion: 2, recovery: envelope, credentials: [] },
  });
  const v2GrantRotate = makeGrant(userRotate.deviceId, userRotate.deviceId, 2);
  expect(
    await dbRotate.updateKeys(userRotate.bundle.id, nextBundleRotate, 1, {
      nextAccessKeyVersion: 2,
      grants: [v2GrantRotate],
    }),
  ).toMatchObject({ bundleVersion: 2, accessKeyVersion: 2 });

  const afterRotateFence = await dbRotate.fenceKeyVersion(userRotate.bundle.id, 1);
  expect(afterRotateFence).toMatchObject({
    bundleVersion: 2,
    accessKeyVersion: 2,
    bundle: nextBundleRotate,
  });
  expect(
    (await dbRotate.getDeviceGrant(userRotate.bundle.id, userRotate.deviceId))?.grant,
  ).toStrictEqual(v2GrantRotate);

  // 4. Cross-account and revoked-device sessions are rejected without mutating bundleVersion.
  await expect(dbRotate.fenceKeyVersion(userFence.bundle.id, 2)).rejects.toThrow("SESSION_EXPIRED");
  expect((await dbFence.account(userFence.bundle.id))?.bundleVersion).toBe(2);

  const secondDev = await addApprovedDevice(
    dbFence,
    userFence.bundle.id,
    userFence.deviceId,
    "revoked-for-fence",
  );
  const revokedSessionId = crypto.randomUUID();
  await accounts.startPasskeySession(
    {
      verifiedKeys: { signPublicKey: pub, encryptPublicKey: pub },
      id: revokedSessionId,
      userId: userFence.bundle.id,
      deviceId: secondDev.deviceId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    userFence.credential.id,
    "approved",
  );
  const dbRevoked = new D1AccountRepository(d1, revokedSessionId, 300_000);
  expect(await dbFence.changeDevice(userFence.bundle.id, secondDev.deviceId, "revoke")).toBe(true);
  await expect(dbRevoked.fenceKeyVersion(userFence.bundle.id, 2)).rejects.toThrow(
    "SESSION_EXPIRED",
  );
  expect((await dbFence.account(userFence.bundle.id))?.bundleVersion).toBe(2);
});

it("fences compromise revocation against a concurrent reissue and restores progress on other devices", async () => {
  const { userId, dev1, session1, syncedBundle } = await setupSyncedAccountForRotation();
  const db = new D1AccountRepository(d1, session1, 300_000);
  const second = await addApprovedDevice(db, userId, dev1, "trusted");
  const lost = await addApprovedDevice(db, userId, dev1, "lost");
  const other = new D1AccountRepository(d1, second.sessionHash, 300_000);
  const previous = "A".repeat(43);
  const next = "B".repeat(43);
  await db.setRecoveryPublicKey(userId, previous);
  expect(await db.compromiseStatus(userId)).toBeNull();
  const bundle = buildRotatedBundle(syncedBundle, 2, 2);
  const updated = v.parse(keyBundleSchema, {
    ...bundle,
    passkeyAccess: { ...bundle.passkeyAccess, recoveryVersion: 2 },
  });
  const grants = [makeGrant(dev1, dev1, 2), makeGrant(second.deviceId, dev1, 2)];
  const options = { nextAccessKeyVersion: 2, grants, recoveryChange: { previous, next } };
  const stale = { ...options, grants: [...grants, makeGrant(lost.deviceId, dev1, 2)] };
  expect(await db.changeDevice(userId, lost.deviceId, "revoke", true)).toBe(true);
  const revoked = new D1AccountRepository(d1, lost.sessionHash, 300_000);
  await expect(revoked.startCompromise(userId)).rejects.toThrow("SESSION_EXPIRED");
  expect(await revoked.compromiseStatus(userId)).toBeNull();
  expect(await db.updateKeys(userId, updated, 1, stale)).toBeUndefined();
  expect(
    await db.updateKeys(userId, updated, 1, { nextAccessKeyVersion: 2, grants }),
  ).toBeUndefined();
  expect(await db.updateKeys(userId, bundle, 1, options)).toBeUndefined();
  expect(await other.compromiseStatus(userId)).toMatchObject({
    requiredRecoveryVersion: 2,
    personalComplete: false,
  });
  expect(await db.updateKeys(userId, updated, 1, options)).toMatchObject({
    recoveryPublicKey: next,
  });
  expect(await other.compromiseStatus(userId)).toMatchObject({
    requiredRecoveryVersion: 2,
    personalComplete: true,
  });
  await database(d1)
    .delete(schema.deviceKeyGrants)
    .where(eq(schema.deviceKeyGrants.targetDeviceId, second.deviceId));
  expect((await other.compromiseStatus(userId))?.personalComplete).toBe(false);
  await other.startCompromise(userId);
  expect(await db.compromiseStatus(userId)).toMatchObject({
    requiredRecoveryVersion: 3,
    personalComplete: false,
  });
});
