import { HTTPException } from "hono/http-exception";
import {
  computeDeviceFingerprint,
  verifyMigrationPeer,
  verifyLegacyMigrationSignatures,
  verifyRecoverySignature,
} from "@veylo/crypto";
import type { D1AccountRepository } from "@veylo/db";
import { type KeyBundle, recoveryChangeTranscript } from "@veylo/shared";
import type { KeysUpdateBody } from "@veylo/shared/requests";
import { assertDeviceProof, expectedDeviceKeys } from "../devices/device-proof";

function assertRecoveryVersion(current: KeyBundle, input: KeysUpdateBody) {
  const previousVersion = current.passkeyAccess?.recoveryVersion ?? 1;
  const version = input.bundle.passkeyAccess?.recoveryVersion ?? 1;
  if (version !== previousVersion + (input.recoveryChange ? 1 : 0)) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
}

export async function verifyRecoveryChange(
  db: D1AccountRepository,
  { userId, deviceId }: { userId: string; deviceId: string },
  current: { bundle: KeyBundle; recoveryPublicKey: string | null },
  input: KeysUpdateBody,
) {
  const change = input.recoveryChange;
  assertRecoveryVersion(current.bundle, input);
  if (!change) return;
  const previous = current.recoveryPublicKey;
  if (!previous || previous === change.recoveryPublicKey || !input.nextAccessKeyVersion) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  const expectedKeys = await approvedKeys(db, userId, deviceId);
  return authorizeChange({ deviceId, userId, previous, expectedKeys }, input, change);
}

async function approvedKeys(db: D1AccountRepository, userId: string, deviceId: string) {
  const device = await db.deviceById(userId, deviceId);
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys || device?.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  return expectedKeys;
}

async function authorizeChange(
  {
    deviceId,
    userId,
    previous,
    expectedKeys,
  }: {
    deviceId: string;
    userId: string;
    previous: string;
    expectedKeys: { signPublicKey: string; encryptPublicKey: string };
  },
  input: KeysUpdateBody,
  change: NonNullable<KeysUpdateBody["recoveryChange"]>,
) {
  const transcript = recoveryChangeTranscript({
    userId,
    deviceId,
    baseVersion: input.baseVersion,
    bundle: input.bundle,
    recoveryPublicKey: change.recoveryPublicKey,
    workspaceRecovery: change.workspaceRecovery,
    migrationWorkspaces: change.migrationWorkspaces,
    migrationDisplayName: change.migrationDisplayName,
    migrationPeers: change.migrationPeers,
    migration: change.legacyDeviceSignature ? change.deviceProof : undefined,
  });
  const keys = await assertDeviceProof(change.deviceProof, {
    purpose: "change-recovery",
    challenge: transcript,
    expectedDeviceId: deviceId,
    expectedKeys: change.legacyDeviceSignature ? undefined : expectedKeys,
  });
  const authorized = change.legacyDeviceSignature
    ? await verifyLegacyMigrationSignatures({
        devicePublicKey: expectedKeys.signPublicKey,
        recoveryPublicKey: previous,
        deviceSignature: change.legacyDeviceSignature,
        recoverySignature: change.previousSignature,
        transcript,
      })
    : await verifyRecoverySignature(previous, change.previousSignature, transcript);
  if (
    (!change.legacyDeviceSignature &&
      (change.migrationDisplayName || change.migrationPeers || change.migrationWorkspaces)) ||
    !authorized ||
    !(await verifyRecoverySignature(change.recoveryPublicKey, change.recoverySignature, transcript))
  ) {
    throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
  }
  return {
    previous,
    next: change.recoveryPublicKey,
    workspaceRecovery: change.workspaceRecovery,
    migration: change.legacyDeviceSignature
      ? {
          deviceId,
          displayName: change.migrationDisplayName,
          workspaces: change.migrationWorkspaces,
          previousKeys: expectedKeys,
          keys,
          peers: await verifiedPeers(
            {
              userId,
              baseVersion: input.baseVersion,
              coordinatorId: deviceId,
              coordinatorFingerprint: keys.keyFingerprint,
            },
            change,
          ),
        }
      : undefined,
  };
}

async function verifiedPeers(
  context: Parameters<typeof verifyMigrationPeer>[0],
  change: NonNullable<KeysUpdateBody["recoveryChange"]>,
) {
  const peers = [];
  for (const peer of change.migrationPeers ?? []) {
    if (peer.deviceId === context.coordinatorId || !(await verifyMigrationPeer(context, peer))) {
      throw new HTTPException(400, { message: "DEVICE_KEY_MISMATCH" });
    }
    const { deviceId, expiresAt, signPublicKey, encryptPublicKey } = peer;
    peers.push({
      deviceId,
      expiresAt,
      previousKeys: {
        signPublicKey: peer.previousSignPublicKey,
        encryptPublicKey: peer.previousEncryptPublicKey,
      },
      keys: {
        signPublicKey,
        encryptPublicKey,
        keyFingerprint: await computeDeviceFingerprint(deviceId, signPublicKey, encryptPublicKey),
      },
    });
  }
  return peers;
}
