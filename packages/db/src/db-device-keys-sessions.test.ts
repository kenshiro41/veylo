import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import {
  pub,
  fp,
  makeGrant,
  setupSyncedAccountForRotation,
  addApprovedDevice,
  buildRotatedBundle,
} from "./db-device-keys.fixture";
import { accounts, register, rotation, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository, database, eq, schema } from "./index";

registerFixtureHooks();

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
