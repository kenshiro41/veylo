import { extractLocalPasskeyRecord } from "@/application/account/local-passkeys.client";
import { registerPasskey } from "@/application/account/passkeys.client";
import {
  createSelfDeviceGrant,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type VaultActions } from "@/application/vault-actions.client";
import { type SealedVak, type VaultRuntime } from "@/application/vault-state.client";
import {
  type DeviceKeyPair,
  enableDeviceKeyAccess,
  encryptAccountDisplayName,
} from "@veylo/crypto";
import {
  type Envelope,
  type KeyBundle,
  type LocalPasskeyRecord,
  type Session,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type RegisteredCloudAccount = {
  session: Session;
  bundle: KeyBundle;
  devicePair: DeviceKeyPair;
  localRecord?: LocalPasskeyRecord;
  sealedVak?: SealedVak;
  accountDisplayName?: string;
  encryptedDisplayName?: Envelope;
};

export async function registerExistingVaultAccount(params: {
  runtime: VaultRuntime;
  actions: VaultActions;
  existingStore: LocalStore | null;
  recoveryKey: string | undefined;
  passkeyName: string | undefined;
  displayName: string | undefined;
  epoch: number;
}): Promise<RegisteredCloudAccount> {
  const { runtime, actions, existingStore, recoveryKey, passkeyName, displayName, epoch } = params;
  const local = existingStore ? await existingStore.bundle() : undefined;
  if (!existingStore || !local) throw new Error("先にこの端末で保管庫を作成してください");
  if (!recoveryKey) throw new Error("同期を設定するには復旧キーを入力してください");
  let nextSealedVak: SealedVak | undefined;
  let encryptedDisplayName: Envelope | undefined;
  const prfState = { enabled: false };
  const res = await registerPasskey(
    local,
    async (credential, devicePair) => {
      prfState.enabled = Boolean(credential);
      const {
        bundle: next,
        vakBytes,
        recoveryPublicKey,
      } = await enableDeviceKeyAccess(local, recoveryKey, runtime.keys, {
        credential,
        replaceCredentials: true,
      });
      try {
        actions.assertNotLocked(epoch);
        const accessKeyVersion = next.passkeyAccess?.keyVersion ?? 1;
        const deviceGrant = await createSelfDeviceGrant(
          devicePair,
          next.id,
          vakBytes,
          accessKeyVersion,
        );
        encryptedDisplayName = displayName
          ? await encryptAccountDisplayName(next, runtime.keys, displayName)
          : undefined;
        nextSealedVak = await sealRuntimeVak(vakBytes, accessKeyVersion);
        return {
          bundle: next,
          recoveryPublicKey,
          deviceGrant,
          ...(encryptedDisplayName ? { encryptedDisplayName } : {}),
        };
      } finally {
        vakBytes.fill(0);
      }
    },
    passkeyName,
    { kind: "existing-vault", store: existingStore, accountDisplayName: displayName },
  );
  const localRecord = prfState.enabled
    ? extractLocalPasskeyRecord(res.registration, passkeyName)
    : undefined;
  return {
    session: res.session,
    bundle: res.bundle,
    devicePair: res.devicePair,
    localRecord,
    sealedVak: nextSealedVak,
    accountDisplayName: displayName,
    encryptedDisplayName,
  };
}
