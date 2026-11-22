import { expect, it } from "vite-plus/test";
import { type DeviceKeyGrant, keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { D1AccountRepository, database, eq, schema } from "./index";
import { accounts, register, registerFixtureHooks } from "./db.fixture";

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
      id: pendingSession,
      userId: user.bundle.id,
      deviceId: pendingId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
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

  expect(await db.changeDevice(user.bundle.id, pendingId, "revoke")).toBe(true);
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
      id: rejSession,
      userId: user.bundle.id,
      deviceId: rejectedId,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now(),
      createdAt: Date.now(),
    },
    user.credential.id,
  );
  expect(await db.rejectDevice(user.bundle.id, rejectedId)).toBe(true);
  expect((await db.deviceById(user.bundle.id, rejectedId))?.status).toBe("rejected");
  expect(await db.session(rejSession)).toBeUndefined();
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
      id: recSession,
      userId: user.bundle.id,
      deviceId: recDevice,
      expiresAt: Date.now() + 600_000,
      reauthAt: Date.now() - 400_000,
      createdAt: Date.now(),
    },
    user.credential.id,
  );

  expect(
    await accounts.recoverPendingDevice(user.bundle.id, recDevice, {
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
      sessionId: recSession,
      recentFor: 300_000,
      revokeOtherDevices: true,
    }),
  ).toBe(true);
  expect((await accounts.deviceById(user.bundle.id, recDevice))?.status).toBe("approved");
  expect((await accounts.deviceById(user.bundle.id, user.deviceId))?.status).toBe("revoked");
  expect(await accounts.session(user.sessionHash)).toBeUndefined();

  const recDb = new D1AccountRepository(d1, recSession, 300_000);
  const v1Grant = makeGrant(recDevice, recDevice, 1);
  expect(await recDb.upsertSelfGrant(user.bundle.id, recDevice, v1Grant)).toBe(true);

  const nextBundle = keyBundleSchema.parse({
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
