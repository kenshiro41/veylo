import { HTTPException } from "hono/http-exception";
import { verifyRecoverySignature } from "@veylo/crypto";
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
  const device = await db.deviceById(userId, deviceId);
  const expectedKeys = expectedDeviceKeys(device);
  if (!expectedKeys || device?.status !== "approved") {
    throw new HTTPException(403, { message: "DEVICE_KEY_MISMATCH" });
  }
  const transcript = recoveryChangeTranscript({
    userId,
    deviceId,
    baseVersion: input.baseVersion,
    bundle: input.bundle,
    recoveryPublicKey: change.recoveryPublicKey,
  });
  await assertDeviceProof(change.deviceProof, {
    purpose: "change-recovery",
    challenge: transcript,
    expectedDeviceId: deviceId,
    expectedKeys,
  });
  if (
    !(await verifyRecoverySignature(previous, change.previousSignature, transcript)) ||
    !(await verifyRecoverySignature(change.recoveryPublicKey, change.recoverySignature, transcript))
  ) {
    throw new HTTPException(400, { message: "RECOVERY_KEY_INVALID" });
  }
  return { previous, next: change.recoveryPublicKey };
}
