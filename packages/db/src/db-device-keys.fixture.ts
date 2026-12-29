import * as v from "valibot";
import { expect } from "vite-plus/test";
import { type DeviceKeyGrant, type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { accounts } from "./db.fixture";
import type { D1AccountRepository } from "./index";

export const envelope = { v: 1 as const, iv: "A".repeat(16), data: "A".repeat(64) };

export const pub = "A".repeat(64);

export const fp = "B".repeat(43);

const sig = "C".repeat(86);

export function makeGrant(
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

export async function setupSyncedAccountForRotation() {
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

export async function addApprovedDevice(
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

export function buildRotatedBundle(
  bundle: KeyBundle,
  vaultVersion: number,
  accessKeyVersion: number,
) {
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
