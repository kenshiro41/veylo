import { extractLocalPasskeyRecord } from "@/application/account/local-passkeys.client";
import { registerPasskey } from "@/application/account/passkeys.client";
import { collectPersonalHistory } from "@/application/account/personal-history.client";
import {
  createSelfDeviceGrant,
  sealRuntimeVak,
} from "@/application/devices/device-identity.client";
import { type VaultTransitions } from "@/application/lifecycle/vault-transitions.client";
import { type SealedVak, type VaultRuntime } from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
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
import {
  KEY_HISTORY_PAGE_SIZE,
  REGISTER_HISTORY_BYTE_LIMIT,
  REGISTER_HISTORY_SEGMENT_LIMIT,
} from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

type Dependencies = { transition: Pick<VaultTransitions, "assertNotLocked"> };

export type RegisteredCloudAccount = {
  session: Session;
  bundle: KeyBundle;
  devicePair: DeviceKeyPair;
  localRecord?: LocalPasskeyRecord;
  sealedVak?: SealedVak;
  accountDisplayName?: string;
  encryptedDisplayName?: Envelope;
};

async function registrationArchive(store: LocalStore, bundle: KeyBundle) {
  const archive = await collectPersonalHistory(store, bundle);
  const encoder = new TextEncoder();
  const bytes = archive.reduce(
    (size, segment) => size + encoder.encode(JSON.stringify(segment)).byteLength,
    0,
  );
  if (archive.length > REGISTER_HISTORY_SEGMENT_LIMIT || bytes > REGISTER_HISTORY_BYTE_LIMIT) {
    throw new Error("鍵履歴がクラウド登録の上限を超えています。この端末では引き続き利用できます");
  }
  return archive;
}

export async function registerExistingVaultAccount(params: {
  runtime: VaultRuntime;
  actions: Dependencies;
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
  const archive = await registrationArchive(existingStore, local);
  actions.transition.assertNotLocked(epoch);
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
        actions.transition.assertNotLocked(epoch);
        for (let start = 0; start < archive.length; start += KEY_HISTORY_PAGE_SIZE) {
          await api.v1.auth.register.history(
            local.id,
            archive.slice(start, start + KEY_HISTORY_PAGE_SIZE),
          );
          actions.transition.assertNotLocked(epoch);
        }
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
