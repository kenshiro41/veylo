import { HTTPException } from "hono/http-exception";
import {
  type DeviceKeyGrant,
  type KeyBundle,
  preservesPasskeyAccess,
  preservesRecoveryKeys,
  requireValue,
} from "@veylo/shared";
import { type KeysUpdateBody } from "@veylo/shared/requests";
import { currentSession, type Ctx, accounts } from "../context";
import { assertSignedGrant } from "../devices/device-proof";

async function requireApproverPublicKey(c: Ctx, userId: string, deviceId: string) {
  const approver = await accounts(c, true).deviceById(userId, deviceId);
  if (!approver || approver.status !== "approved" || !approver.signPublicKey)
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  return approver.signPublicKey;
}

async function verifyRotationGrants(
  c: Ctx,
  params: {
    userId: string;
    grants: DeviceKeyGrant[];
    expectedVersion: number;
    requireAllApproved: boolean;
  },
) {
  const { userId, grants, expectedVersion, requireAllApproved } = params;
  const approverId = currentSession(c).deviceId;
  const approverPublicKey = await requireApproverPublicKey(c, userId, approverId);
  const approvedDevices = await accounts(c, true).approvedDevicesWithKeys(userId);
  const byId = new Map(approvedDevices.map((d) => [d.id, d]));
  const seen = new Set<string>();
  for (const grant of grants) {
    if (seen.has(grant.targetDeviceId))
      throw new HTTPException(400, { message: "INVALID_REQUEST" });
    seen.add(grant.targetDeviceId);
    const target = byId.get(grant.targetDeviceId);
    if (!target?.signPublicKey || !target.encryptPublicKey)
      throw new HTTPException(409, { message: "KEY_CONFLICT" });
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
  return (
    next.id === userId &&
    preservesPasskeyAccess(previous, next) &&
    preservesRecoveryKeys(previous, next) &&
    previous.vaults.every((vault) =>
      next.vaults.some((n) => n.id === vault.id && n.keyVersion <= vault.keyVersion + 1),
    )
  );
}

function assertRecoveryKeyUnchanged(
  currentKey: string | null | undefined,
  requestedKey: string | undefined,
) {
  if (requestedKey !== undefined && currentKey && currentKey !== requestedKey)
    throw new HTTPException(409, { message: "KEY_CONFLICT" });
}

function validateNextAccessKeyUpdate(input: KeysUpdateBody, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  const bundleAkv = access?.keyVersion ?? 1;
  if (
    !access ||
    input.nextAccessKeyVersion !== currentAkv + 1 ||
    bundleAkv !== input.nextAccessKeyVersion ||
    !input.grants
  )
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  return input.nextAccessKeyVersion;
}

function validateSameAccessKeyUpdate(input: KeysUpdateBody, currentAkv: number) {
  const access = input.bundle.passkeyAccess;
  if (access && (access.keyVersion ?? 1) !== currentAkv)
    throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  if (input.grants && !access) throw new HTTPException(400, { message: "VAULT_IDENTITY_MISMATCH" });
  return currentAkv;
}

export async function validateKeyUpdateOptions(
  c: Ctx,
  params: {
    userId: string;
    current: { recoveryPublicKey?: string | null; accessKeyVersion?: number | null };
    input: KeysUpdateBody;
  },
) {
  const { userId, current, input } = params;
  const currentAkv = current.accessKeyVersion ?? 1;
  assertRecoveryKeyUnchanged(current.recoveryPublicKey, input.recoveryPublicKey);
  if (input.nextAccessKeyVersion !== undefined) {
    const expectedVersion = validateNextAccessKeyUpdate(input, currentAkv);
    await verifyRotationGrants(c, {
      userId,
      grants: requireValue(input.grants),
      expectedVersion,
      requireAllApproved: true,
    });
    return;
  }
  const expectedVersion = validateSameAccessKeyUpdate(input, currentAkv);
  if (input.grants)
    await verifyRotationGrants(c, {
      userId,
      grants: input.grants,
      expectedVersion,
      requireAllApproved: false,
    });
}
