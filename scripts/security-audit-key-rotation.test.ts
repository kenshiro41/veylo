import { expect, test } from "bun:test";
import { app } from "../apps/api/src/index";
import { randomToken, tokenHash } from "../packages/auth/src/index";
import {
  type DeviceKeyPair,
  generateDeviceKeyPair,
  generateRecoveryKey,
  rotateVaultWithNewAccessKey,
  setupSyncedVault,
  wrapVaultAccessKeyForDevice,
} from "../packages/crypto/src/index";
import { requireValue } from "../tests/fixtures/required";
import { accounts, db, env, registerFixtureHooks, request } from "./security-audit.fixture";

registerFixtureHooks();

function grantsFor(userId: string) {
  return db
    .prepare(`select target_device_id as deviceId, access_key_version as version, signature
      from device_key_grants where user_id = ? order by target_device_id`)
    .bind(userId)
    .all<{ deviceId: string; version: number; signature: string }>();
}

test("requires explicit revocation to rotate a 65-device account and publishes all 64 remaining grants", async () => {
  const recoveryKey = generateRecoveryKey();
  const initial = await setupSyncedVault(recoveryKey);
  const { bundle, vakBytes } = initial;
  const approver = await generateDeviceKeyPair(crypto.randomUUID());
  const peers = await Promise.all(
    Array.from({ length: 64 }, () => generateDeviceKeyPair(crypto.randomUUID())),
  );
  const extra = requireValue(peers.at(-1));
  const token = randomToken();
  const now = Date.now();
  const signGrant = (target: DeviceKeyPair, key: Uint8Array, accessKeyVersion: number) =>
    wrapVaultAccessKeyForDevice({
      vakBytes: key,
      userId: bundle.id,
      approverDeviceId: approver.deviceId,
      approverSignKey: approver.signPrivateKey,
      approverSignPublicKey: approver.signPublicKey,
      targetDeviceId: target.deviceId,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
      accessKeyVersion,
    });
  await accounts.register({
    bundle,
    deviceId: approver.deviceId,
    deviceHash: randomToken(),
    name: "approver",
    signPublicKey: approver.signPublicKey,
    encryptPublicKey: approver.encryptPublicKey,
    keyFingerprint: approver.fingerprint,
    deviceGrant: await signGrant(approver, vakBytes, 1),
    sessionHash: await tokenHash(token),
    expiresAt: now + 600_000,
    credential: { id: randomToken(), publicKey: "AAAA", transports: [], counter: 0 },
  });
  await db.batch(
    peers.map((peer) =>
      db
        .prepare(`insert into devices (id, user_id, token_hash, name, status, created_at, last_seen_at,
          sign_public_key, encrypt_public_key, key_fingerprint, approved_at, approved_by_device_id)
        values (?, ?, ?, 'peer', 'approved', ?, ?, ?, ?, ?, ?, ?)`)
        .bind(
          peer.deviceId,
          bundle.id,
          randomToken(),
          now,
          now,
          peer.signPublicKey,
          peer.encryptPublicKey,
          peer.fingerprint,
          now,
          approver.deviceId,
        ),
    ),
  );
  await accounts.upsertSelfGrant(bundle.id, extra.deviceId, await signGrant(extra, vakBytes, 1));
  const before = await accounts.account(bundle.id);
  const priorGrants = (await grantsFor(bundle.id)).results;
  expect(priorGrants).toHaveLength(2);
  const rotated = await rotateVaultWithNewAccessKey(bundle, bundle.vaults[0].id, recoveryKey);
  const grants = await Promise.all(
    [approver, ...peers].map((peer) => signGrant(peer, rotated.vakBytes, rotated.accessKeyVersion)),
  );
  vakBytes.fill(0);
  rotated.vakBytes.fill(0);
  const attemptRotation = async (targets: typeof grants) =>
    app.fetch(
      await request("/keys", token, {
        bundle: rotated.bundle,
        baseVersion: 1,
        nextAccessKeyVersion: rotated.accessKeyVersion,
        grants: targets,
      }),
      env,
    );

  const oversized = await attemptRotation(grants);
  expect(oversized.status).toBe(400);
  expect(await oversized.json()).toEqual({ error: "INVALID_REQUEST" });
  const remaining = grants.slice(0, -1);
  const incomplete = await attemptRotation(remaining);
  expect(incomplete.status).toBe(409);
  expect(await incomplete.json()).toEqual({ error: "KEY_CONFLICT" });
  expect(await accounts.account(bundle.id)).toEqual(before);
  expect((await grantsFor(bundle.id)).results).toEqual(priorGrants);

  const notifications: Promise<unknown>[] = [];
  const revoked = await app.fetch(
    await request(`/devices/${extra.deviceId}/revoke`, token, {}),
    env,
    { waitUntil: (task) => notifications.push(task), passThroughOnException() {}, props: {} },
  );
  expect(revoked.status).toBe(200);
  await Promise.all(notifications);
  const successful = await attemptRotation(remaining);
  expect(successful.status).toBe(200);
  expect(await successful.json()).toEqual({ version: 2 });
  expect(await accounts.account(bundle.id)).toMatchObject({
    bundle: rotated.bundle,
    bundleVersion: 2,
    accessKeyVersion: 2,
  });
  expect((await grantsFor(bundle.id)).results).toEqual(
    remaining
      .map(({ targetDeviceId, accessKeyVersion, signature }) => ({
        deviceId: targetDeviceId,
        version: accessKeyVersion,
        signature,
      }))
      .toSorted((a, b) => a.deviceId.localeCompare(b.deviceId)),
  );
});
