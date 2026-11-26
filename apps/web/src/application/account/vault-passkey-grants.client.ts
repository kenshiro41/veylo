import type { PasskeyKey } from "@/application/account/passkeys.client";
import {
  claimDeviceAccessKey,
  loadDeviceIdentity,
  storeSelfDeviceGrant,
} from "@/application/devices/device-identity.client";
import { ApiError } from "@veylo/api-client";
import { unwrapAccessKeyWithPasskey } from "@veylo/crypto";
import type { KeyBundle, Session } from "@veylo/shared";

async function tryClaimGrant(session: Session, expectedAccessKeyVersion?: number) {
  const identity = await loadDeviceIdentity();
  if (!identity || identity.deviceId !== session.deviceId) return;
  try {
    return await claimDeviceAccessKey(identity, session.userId, expectedAccessKeyVersion);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
}

export async function maybeUploadSelfGrant(
  session: Session,
  vakBytes: Uint8Array,
  accessKeyVersion = 1,
  replace = false,
) {
  if (session.hasGrant && !replace) return;
  const identity = await loadDeviceIdentity();
  if (!identity || identity.deviceId !== session.deviceId) return;
  await storeSelfDeviceGrant(identity, session.userId, vakBytes, accessKeyVersion).catch(() => {});
}

export async function unwrapWithPrfOrGrant(
  target: KeyBundle,
  credential: PasskeyKey | undefined,
  session: Session,
  localBundle?: KeyBundle,
) {
  const expectedVersion = target.passkeyAccess?.keyVersion ?? 1;
  // A newer VAK must have a signed Grant from a pinned device, even with a usable PRF wrap.
  if (!credential || rotatedSince(localBundle, expectedVersion))
    return tryClaimGrant(session, expectedVersion);
  try {
    return await unwrapAccessKeyWithPasskey(target, credential);
  } catch (error) {
    if (session.hasGrant !== false) {
      const claimed = await tryClaimGrant(session, expectedVersion);
      if (claimed) return claimed;
    }
    throw error;
  }
}

function rotatedSince(localBundle: KeyBundle | undefined, expectedVersion: number) {
  const access = localBundle?.passkeyAccess;
  return access && expectedVersion > (access.keyVersion ?? 1);
}
