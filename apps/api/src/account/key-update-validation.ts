import { HTTPException } from "hono/http-exception";
import { type D1AccountRepository } from "@veylo/db";
import {
  type DeviceKeyGrant,
  type KeyBundle,
  preservesPasskeyAccess,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";
import { type KeysUpdateBody } from "@veylo/shared/requests";
import { assertSignedGrant } from "../devices/device-proof";

type Replacement = { deviceId: string; keys: { signPublicKey: string; encryptPublicKey: string } };
type MigrationKeys = Replacement & { peers: Replacement[] };

async function requireApproverPublicKey(db: D1AccountRepository, userId: string, deviceId: string) {
  const approver = await db.deviceById(userId, deviceId);
  if (!approver || approver.status !== "approved" || !approver.signPublicKey) {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  return approver.signPublicKey;
}

async function rotationRoster(
  db: D1AccountRepository,
  userId: string,
  approverId: string,
  keys?: MigrationKeys,
) {
  const approvedDevices = await db.approvedDevicesWithKeys(userId);
  if (!keys) {
    return {
      approvedDevices,
      approverPublicKey: await requireApproverPublicKey(db, userId, approverId),
    };
  }
  const replacements = [keys, ...keys.peers];
  const ids = new Set(replacements.map((row) => row.deviceId));
  if (
    approvedDevices.length !== replacements.length ||
    approvedDevices.some((row) => !ids.has(row.id))
  ) {
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
  }
  return {
    approvedDevices: replacements.map(({ deviceId, keys: replacement }) => ({
      id: deviceId,
      ...replacement,
    })),
    approverPublicKey: keys.keys.signPublicKey,
  };
}

async function verifyRotationGrants(
  db: D1AccountRepository,
  params: {
    userId: string;
    deviceId: string;
    grants: DeviceKeyGrant[];
    migrationKeys?: MigrationKeys;
    expectedVersion: number;
    requireAllApproved: boolean;
  },
) {
  const { userId, deviceId: approverId, grants, expectedVersion, requireAllApproved } = params;
  const { approverPublicKey, approvedDevices } = await rotationRoster(
    db,
    userId,
    approverId,
    params.migrationKeys,
  );
  const byId = new Map(approvedDevices.map((d) => [d.id, d]));
  const seen = new Set<string>();
  for (const grant of grants) {
    if (seen.has(grant.targetDeviceId)) {
      throw new HTTPException(400, { message: "INVALID_REQUEST" });
    }
    seen.add(grant.targetDeviceId);
    const target = byId.get(grant.targetDeviceId);
    if (!target?.signPublicKey || !target.encryptPublicKey) {
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
    }
    await assertSignedGrant({
      grant,
      userId,
      targetDeviceId: target.id,
      targetSignPublicKey: target.signPublicKey,
      targetEncryptPublicKey: target.encryptPublicKey,
      approverPublicKey,
      expectedApproverDeviceId: approverId,
      expectedKind: "device",
      expectedAccessKeyVersion: expectedVersion,
    });
  }
  const missing =
    requireAllApproved &&
    approvedDevices.some((d) => d.signPublicKey && d.encryptPublicKey && !seen.has(d.id));
  if (missing) throw new HTTPException(409, { message: "KEY_CONFLICT" });
}

export function validKeyBundleTransition(userId: string, previous: KeyBundle, next: KeyBundle) {
  const advancesAccessKey =
    (next.passkeyAccess?.keyVersion ?? 1) > (previous.passkeyAccess?.keyVersion ?? 1);
  const allowedVaultAdvance = !previous.passkeyAccess || advancesAccessKey ? 1 : 0;
  return (
    next.id === userId &&
    preservesPasskeyAccess(previous, next) &&
    preservesRecoveryKeys(previous, next) &&
    previous.vaults.every((vault) =>
      next.vaults.some(
        (n) =>
          n.id === vault.id &&
          n.keyVersion <= vault.keyVersion + allowedVaultAdvance &&
          (vault.history ||
            !n.history ||
            (n.keyVersion === vault.keyVersion + 1 &&
              n.history.previous === null &&
              n.legacyRecovery?.length === vault.previous.length + 1)),
      ),
    )
  );
}

function validateNextAccessKeyUpdate(input: KeysUpdateBody, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  const bundleAkv = access?.keyVersion ?? 1;
  if (
    !access ||
    input.nextAccessKeyVersion !== currentAkv + 1 ||
    bundleAkv !== input.nextAccessKeyVersion ||
    !input.grants
  ) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  return input.nextAccessKeyVersion;
}

function validateSameAccessKeyUpdate(input: KeysUpdateBody, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  if (access && (access.keyVersion ?? 1) !== currentAkv) {
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  }
  if (input.grants && !access) throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  return currentAkv;
}

export async function validateKeyUpdateOptions(
  db: D1AccountRepository,
  params: {
    userId: string;
    deviceId: string;
    migrationKeys?: MigrationKeys;
    current: { accessKeyVersion?: number | null };
    input: KeysUpdateBody;
  },
) {
  const { userId, deviceId, current, input } = params;
  const currentAkv = current.accessKeyVersion ?? 1;
  if (input.nextAccessKeyVersion !== undefined) {
    const expectedVersion = validateNextAccessKeyUpdate(input, currentAkv);
    await verifyRotationGrants(db, {
      userId,
      deviceId,
      grants: requireValue(input.grants),
      expectedVersion,
      requireAllApproved: true,
      migrationKeys: params.migrationKeys,
    });
    return;
  }
  const expectedVersion = validateSameAccessKeyUpdate(input, currentAkv);
  if (input.grants) {
    await verifyRotationGrants(db, {
      userId,
      deviceId,
      grants: input.grants,
      expectedVersion,
      requireAllApproved: false,
    });
  }
}
