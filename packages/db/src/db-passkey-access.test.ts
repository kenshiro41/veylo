import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { keyBundleSchema, type KeyBundle } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import { requireValue } from "../../../tests/fixtures/required";
import { accounts, register, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository } from "./index";

registerFixtureHooks();
const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };
function legacySession(userId: string, deviceId: string, expiresAt: number) {
  return {
    verifiedKeys: { signPublicKey: null, encryptPublicKey: null },
    id: crypto.randomUUID(),
    userId,
    deviceId,
    expiresAt,
    reauthAt: Date.now(),
    createdAt: Date.now(),
  };
}

function withPasskeys(bundle: KeyBundle, ...ids: string[]) {
  return v.parse(keyBundleSchema, {
    ...bundle,
    kdf: null,
    passkeyAccess: {
      v: 1,
      recovery: envelope,
      credentials: ids.map((id) => ({ id, key: envelope })),
    },
  });
}

it("commits only wraps for registered credentials and adds a new registration with its wrap atomically", async () => {
  const { bundle, credential, sessionHash } = await register();
  const db = new D1AccountRepository(d1, sessionHash, 300000);
  const spare = { ...credential, id: crypto.randomUUID() };
  const enabled = withPasskeys(bundle, credential.id);
  expect(await db.updateKeys(bundle.id, withPasskeys(bundle, spare.id), 1)).toBeUndefined();
  expect(await db.updateKeys(bundle.id, enabled, 1)).toMatchObject({ bundleVersion: 2 });
  const next = withPasskeys(bundle, credential.id, spare.id);
  expect(await db.addUnlockPasskey(bundle.id, spare, next, 1)).toBe(false);
  const newerVaults = next.vaults.map((vault) => ({
    ...vault,
    keyVersion: vault.keyVersion + 1,
    previous: [...vault.previous, vault],
  }));
  expect(await db.addUnlockPasskey(bundle.id, spare, { ...next, vaults: newerVaults }, 2)).toBe(
    false,
  );
  expect(await db.passkey(spare.id)).toBeUndefined();
  expect(await db.addUnlockPasskey(bundle.id, spare, next, 2)).toBe(true);
  expect(await db.passkey(spare.id)).toMatchObject({ userId: bundle.id });
  expect(await db.account(bundle.id)).toMatchObject({ bundleVersion: 3, bundle: next });
  expect(await db.addUnlockPasskey(bundle.id, spare, next, 3)).toBe(false);
});

it("keeps the last unlock credential and prevents a revoked credential from racing session creation", async () => {
  const { bundle, sessionHash, credential, deviceId, expiresAt } = await register();
  const db = new D1AccountRepository(d1, sessionHash, 300000);
  const enabled = withPasskeys(bundle, credential.id);
  expect(await db.updateKeys(bundle.id, enabled, 1)).toBeDefined();
  expect(
    await db.revokePasskey(bundle.id, credential.id, requireValue(await db.account(bundle.id))),
  ).toBe(false);
  const spare = { ...credential, id: crypto.randomUUID() };
  const next = withPasskeys(bundle, credential.id, spare.id);
  expect(await db.addUnlockPasskey(bundle.id, spare, next, 2)).toBe(true);
  const spareSession = legacySession(bundle.id, deviceId, expiresAt);
  expect(await accounts.startPasskeySession(spareSession, spare.id, "approved")).toBe(true);
  expect(await db.revokePasskey(bundle.id, spare.id, { bundle: next, bundleVersion: 2 })).toBe(
    false,
  );
  expect(await db.revokePasskey(bundle.id, spare.id, { bundle: next, bundleVersion: 3 })).toBe(
    true,
  );
  expect(await db.passkey(spare.id)).toBeUndefined();
  expect(await db.account(bundle.id)).toMatchObject({ bundleVersion: 4, bundle: enabled });
  expect(await db.session(spareSession.id)).toBeUndefined();
  expect(await db.session(sessionHash)).toBeDefined();
  const session = legacySession(bundle.id, deviceId, expiresAt);
  expect(await accounts.startPasskeySession(session, spare.id, "approved")).toBe(false);
  expect(await accounts.startPasskeySession(session, credential.id, "approved")).toBe(true);
});

it.for([
  {
    expectedStatus: "approved" as const,
    action: "revoke",
    currentStatus: "revoked",
    runAction: (db: D1AccountRepository, userId: string, deviceId: string) =>
      db.changeDevice(userId, deviceId, "revoke"),
  },
  {
    expectedStatus: "pending" as const,
    action: "reject",
    currentStatus: "rejected",
    runAction: (db: D1AccountRepository, userId: string, deviceId: string) =>
      db.rejectDevice(userId, deviceId),
  },
])(
  "does not start a session for a device read as $expectedStatus after $action wins the race",
  async ({ expectedStatus, currentStatus, runAction }) => {
    const { bundle, credential, sessionHash, expiresAt } = await register();
    const deviceId = crypto.randomUUID();
    await accounts.addDevice({
      id: deviceId,
      userId: bundle.id,
      tokenHash: crypto.randomUUID(),
      name: "test browser",
      status: expectedStatus,
      createdAt: 1,
      lastSeenAt: 1,
    });
    const session = legacySession(bundle.id, deviceId, expiresAt);
    const db = new D1AccountRepository(d1, sessionHash, 300_000);
    expect(await runAction(db, bundle.id, deviceId)).toBe(true);
    expect(
      await accounts.startPasskeySession(session, credential.id, expectedStatus, sessionHash),
    ).toBe(false);
    expect(await accounts.session(session.id)).toBeUndefined();
    expect(await accounts.session(sessionHash)).toBeDefined();
    expect(await accounts.deviceById(bundle.id, deviceId)).toMatchObject({
      status: currentStatus,
      lastSeenAt: 1,
    });
  },
);

it("does not start a session for a device read as pending after approve wins the race until retried as approved", async () => {
  const { bundle, credential, sessionHash, expiresAt } = await register();
  const deviceId = crypto.randomUUID();
  await accounts.addDevice({
    id: deviceId,
    userId: bundle.id,
    tokenHash: crypto.randomUUID(),
    name: "test browser",
    status: "pending",
    createdAt: 1,
    lastSeenAt: 1,
  });
  const session = legacySession(bundle.id, deviceId, expiresAt);
  const db = new D1AccountRepository(d1, sessionHash, 300_000);
  expect(await db.changeDevice(bundle.id, deviceId, "approve")).toBe(true);
  expect(await accounts.startPasskeySession(session, credential.id, "pending", sessionHash)).toBe(
    false,
  );
  expect(await accounts.session(session.id)).toBeUndefined();
  expect(await accounts.session(sessionHash)).toBeDefined();
  expect(await accounts.deviceById(bundle.id, deviceId)).toMatchObject({
    status: "approved",
    lastSeenAt: 1,
  });
  expect(await accounts.startPasskeySession(session, credential.id, "approved", sessionHash)).toBe(
    true,
  );
  expect(await accounts.session(session.id)).toMatchObject({
    session: { credentialId: credential.id },
    device: { status: "approved" },
  });
  expect((await accounts.deviceById(bundle.id, deviceId))?.lastSeenAt).toBeGreaterThan(1);
  expect(await accounts.session(sessionHash)).toBeUndefined();
});

it("allows revoking a PRF credential when a non-PRF passkey remains without revoking device approval", async () => {
  const { bundle, sessionHash, credential, deviceId } = await register();
  const db = new D1AccountRepository(d1, sessionHash, 300000);
  const enabled = withPasskeys(bundle, credential.id);
  expect(await db.updateKeys(bundle.id, enabled, 1)).toBeDefined();
  const nonPrf = { ...credential, id: crypto.randomUUID() };
  expect(await db.addPasskey(bundle.id, nonPrf)).toBe(true);
  const current = requireValue(await db.account(bundle.id));
  expect(await db.revokePasskey(bundle.id, credential.id, current)).toBe(true);
  expect((await db.account(bundle.id))?.bundle.passkeyAccess?.credentials).toStrictEqual([]);
  expect((await db.deviceById(bundle.id, deviceId))?.status).toBe("approved");
});

it("can revoke a legacy spare and guards credential writes from expired sessions", async () => {
  const { bundle, sessionHash, credential, deviceId, expiresAt } = await register();
  const db = new D1AccountRepository(d1, sessionHash, 300000);
  const spare = { ...credential, id: crypto.randomUUID() };
  expect(await db.addPasskey(bundle.id, spare)).toBe(true);
  const spareSession = legacySession(bundle.id, deviceId, expiresAt);
  expect(await accounts.startPasskeySession(spareSession, spare.id, "approved")).toBe(true);
  expect(await db.revokePasskey(bundle.id, spare.id, { bundle, bundleVersion: 1 })).toBe(true);
  expect(await db.session(spareSession.id)).toBeUndefined();
  expect(await db.session(sessionHash)).toBeDefined();
  await accounts.removeSession(sessionHash);
  await expect(
    db.addUnlockPasskey(bundle.id, spare, withPasskeys(bundle, spare.id), 2),
  ).rejects.toThrow("SESSION_EXPIRED");
  await expect(
    db.revokePasskey(bundle.id, credential.id, { bundle, bundleVersion: 2 }),
  ).rejects.toThrow("SESSION_EXPIRED");
});

it("rejects addUnlockPasskey when accessKeyVersion drifts, credentials are unregistered, or a foreign vault is injected", async () => {
  const { bundle, credential, sessionHash } = await register();
  const otherUser = await register();
  const db = new D1AccountRepository(d1, sessionHash, 300000);
  const enabled = withPasskeys(bundle, credential.id);
  expect(await db.updateKeys(bundle.id, enabled, 1)).toMatchObject({ bundleVersion: 2 });

  const spare = { ...credential, id: crypto.randomUUID() };
  const bumpedVersion = v.parse(keyBundleSchema, {
    ...enabled,
    passkeyAccess: {
      v: 1,
      keyVersion: 2,
      recovery: { ...envelope, iv: "B".repeat(16) },
      credentials: [
        { id: credential.id, key: envelope },
        { id: spare.id, key: envelope },
      ],
    },
  });
  expect(await db.addUnlockPasskey(bundle.id, spare, bumpedVersion, 2)).toBe(false);
  expect(await db.passkey(spare.id)).toBeUndefined();

  const missingNewCred = withPasskeys(bundle, credential.id);
  expect(await db.addUnlockPasskey(bundle.id, spare, missingNewCred, 2)).toBe(false);

  const unregisteredOther = withPasskeys(bundle, credential.id, spare.id, crypto.randomUUID());
  expect(await db.addUnlockPasskey(bundle.id, spare, unregisteredOther, 2)).toBe(false);

  const foreignVaultBundle = v.parse(keyBundleSchema, {
    ...withPasskeys(bundle, credential.id, spare.id),
    vaults: [bundle.vaults[0], { ...otherUser.bundle.vaults[0], kind: "passwords" }],
  });
  expect(await db.addUnlockPasskey(bundle.id, spare, foreignVaultBundle, 2)).toBe(false);
  expect(await db.passkey(spare.id)).toBeUndefined();
  expect(await db.account(bundle.id)).toMatchObject({ bundleVersion: 2, accessKeyVersion: 1 });
});
