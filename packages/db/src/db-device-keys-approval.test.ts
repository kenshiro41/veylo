import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { type DeviceKeyGrant, keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { envelope, pub, fp, makeGrant } from "./db-device-keys.fixture";
import { accounts, register, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository, database, eq, schema } from "./index";

registerFixtureHooks();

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
