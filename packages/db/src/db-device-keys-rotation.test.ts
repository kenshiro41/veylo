import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import { keyBundleSchema } from "@veylo/shared";
import { d1 } from "../../../tests/fixtures/d1";
import {
  envelope,
  pub,
  fp,
  makeGrant,
  setupSyncedAccountForRotation,
  addApprovedDevice,
  buildRotatedBundle,
} from "./db-device-keys.fixture";
import { accounts, mutation, register, registerFixtureHooks } from "./db.fixture";
import { D1AccountRepository, D1ItemRepository, database, eq, schema } from "./index";

registerFixtureHooks();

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
