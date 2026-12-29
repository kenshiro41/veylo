import { randomToken } from "../../../../packages/auth/src/index";
import type { generateDeviceKeyPair } from "./api.fixture";
import { userId, wrapVaultAccessKeyForDevice } from "./api.fixture";

export const vak = new Uint8Array(32).fill(7);

export const recoveryKey = randomToken();

export function signedSelfGrant(
  pair: Awaited<ReturnType<typeof generateDeviceKeyPair>>,
  accessKeyVersion = 1,
) {
  return wrapVaultAccessKeyForDevice({
    vakBytes: vak,
    userId,
    approverDeviceId: pair.deviceId,
    approverSignKey: pair.signPrivateKey,
    approverSignPublicKey: pair.signPublicKey,
    targetDeviceId: pair.deviceId,
    targetSignPublicKey: pair.signPublicKey,
    targetEncryptPublicKey: pair.encryptPublicKey,
    accessKeyVersion,
  });
}

export function mockDevicesById<T extends { id: string }>(records: readonly T[]) {
  const byId = new Map(records.map((record) => [record.id, record]));
  return async (_u: string, id: string) => byId.get(id);
}
