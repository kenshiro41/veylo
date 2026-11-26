import type { PasskeyKey } from "@/application/account/passkeys.client";
import {
  claimDeviceAccessKey,
  loadDeviceIdentity,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import type { VaultRuntime } from "@/application/vault-state.client";
import { ApiError } from "@veylo/api-client";
import { unwrapAccessKeyWithPasskey } from "@veylo/crypto";
import type { KeyBundle, Session } from "@veylo/shared";

export async function tryClaimGrant(session: Session, expectedAccessKeyVersion?: number) {
  const identity = await loadDeviceIdentity();
  if (!identity || identity.deviceId !== session.deviceId) return;
  try {
    return await claimDeviceAccessKey(identity, session.userId, expectedAccessKeyVersion);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
}

async function maybeUploadSelfGrant(
  session: Session,
  vakBytes: Uint8Array,
  accessKeyVersion: number,
) {
  if (session.hasGrant) return;
  const identity = await loadDeviceIdentity();
  if (!identity || identity.deviceId !== session.deviceId) return;
  await storeSelfDeviceGrant(identity, session.userId, vakBytes, accessKeyVersion).catch(() => {});
}

async function unwrapViaPasskeyAndUploadGrant(
  target: KeyBundle,
  credential: PasskeyKey,
  session: Session,
  expectedVersion: number,
) {
  const vakBytes = await unwrapAccessKeyWithPasskey(target, credential);
  try {
    await maybeUploadSelfGrant(session, vakBytes, expectedVersion);
    return vakBytes;
  } catch (error) {
    vakBytes.fill(0);
    throw error;
  }
}

export async function unwrapWithPrfOrGrant(
  target: KeyBundle,
  credential: PasskeyKey,
  session: Session,
) {
  const expectedVersion = target.passkeyAccess?.keyVersion ?? 1;
  try {
    return await unwrapViaPasskeyAndUploadGrant(target, credential, session, expectedVersion);
  } catch (error) {
    if (session.hasGrant !== false) {
      const claimed = await tryClaimGrant(session, expectedVersion);
      if (claimed) return claimed;
    }
    throw error;
  }
}

export async function unwrapForOpen(
  target: KeyBundle,
  proof: NonNullable<VaultRuntime["pendingPasskey"]>,
  session: Session,
) {
  if (proof.credential) return unwrapWithPrfOrGrant(target, proof.credential, session);
  return tryClaimGrant(session, target.passkeyAccess?.keyVersion ?? 1);
}
