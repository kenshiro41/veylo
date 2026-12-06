import * as v from "valibot";
import { type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { deriveRecoveryPublicKey } from "./device-keys";
import { aes, itemKey, random, seal, type Unlocked } from "./primitives";
import {
  accessAAD,
  accessKeyBytes,
  type PasskeyKey,
  recoveryWrappingKey,
  rewrapVaults,
  unlockWithKey,
  unwrapVaultKey,
  verifyKeysMatch,
  wrapAAD,
} from "./vault-helpers";

export async function setupSyncedVault(recoveryKey: string, credential?: PasskeyKey) {
  const id = crypto.randomUUID();
  const vid = crypto.randomUUID();
  const vak = random();
  const vmk = random();
  try {
    const rk = await recoveryWrappingKey(recoveryKey);
    const vakKey = await aes(vak);
    const vault = {
      id: vid,
      kind: "notes" as const,
      keyVersion: 1,
      previous: [],
      master: await seal(vakKey, vmk, wrapAAD(id, vid, 1, "master")),
      recovery: await seal(rk, vmk, wrapAAD(id, vid, 1, "recovery")),
    };
    const credentials = credential
      ? [
          {
            id: credential.id,
            key: await seal(credential.key, vak, accessAAD(id, credential.id, 1)),
          },
        ]
      : [];
    const bundle = v.parse(keyBundleSchema, {
      v: 1,
      id,
      kdf: null,
      vaults: [vault],
      passkeyAccess: {
        v: 1,
        keyVersion: 1,
        recovery: await seal(rk, vak, accessAAD(id, null, 1)),
        credentials,
      },
    });
    const keys: Unlocked = new Map([[vid, await aes(vmk)]]);
    const recoveryPublicKey = await deriveRecoveryPublicKey(recoveryKey, id);
    return { bundle, keys, vakBytes: new Uint8Array(vak), recoveryKey, recoveryPublicKey };
  } finally {
    vak.fill(0);
    vmk.fill(0);
  }
}

export async function unlockWithAccessKey(bundle: KeyBundle, vakBytes: Uint8Array) {
  if (vakBytes.length !== 32) throw new Error("保管庫の解除鍵の長さが不正です");
  return unlockWithKey(bundle, await aes(vakBytes));
}

export async function unwrapAccessKeyWithPasskey(bundle: KeyBundle, credential: PasskeyKey) {
  const access = bundle.passkeyAccess;
  const wrap = access?.credentials.find(({ id }) => id === credential.id);
  if (!access || !wrap) {
    throw new Error("このパスキーでは保管庫を開けません。別のパスキーか復旧キーを使ってください");
  }
  try {
    return await accessKeyBytes(credential.key, wrap.key, {
      bundleId: bundle.id,
      credentialId: credential.id,
      keyVersion: access.keyVersion ?? 1,
    });
  } catch {
    throw new Error("パスキーと保管庫の鍵が一致しません。別のパスキーか復旧キーを使ってください");
  }
}

export async function unwrapAccessKeyWithRecovery(bundle: KeyBundle, recoveryKey: string) {
  const access = bundle.passkeyAccess;
  if (!access) throw new Error("パスキー解除用の鍵情報がありません");
  const recovery = await recoveryWrappingKey(recoveryKey);
  return accessKeyBytes(recovery, access.recovery, {
    bundleId: bundle.id,
    credentialId: null,
    keyVersion: access.keyVersion ?? 1,
  });
}

export async function addPasskeyWrapWithAccessKey(
  bundle: KeyBundle,
  vakBytes: Uint8Array,
  credential: PasskeyKey,
  current: Unlocked,
) {
  const access = bundle.passkeyAccess;
  if (!access) throw new Error("パスキー解除が有効ではありません");
  if (vakBytes.length !== 32) throw new Error("保管庫の解除鍵の長さが不正です");
  const version = access.keyVersion ?? 1;
  const key = await seal(credential.key, vakBytes, accessAAD(bundle.id, credential.id, version));
  const next = v.parse(keyBundleSchema, {
    ...bundle,
    passkeyAccess: {
      ...access,
      credentials: [
        ...access.credentials.filter(({ id }) => id !== credential.id),
        { id: credential.id, key },
      ],
    },
  });
  const candidate = await unlockWithAccessKey(next, vakBytes);
  try {
    await verifyKeysMatch(next, candidate, current, itemKey);
  } finally {
    candidate.clear();
  }
  const unwrappedVak = await unwrapAccessKeyWithPasskey(next, credential);
  let prfOpened: Unlocked | undefined;
  try {
    prfOpened = await unlockWithAccessKey(next, unwrappedVak);
    await verifyKeysMatch(next, prfOpened, current, itemKey);
  } finally {
    unwrappedVak.fill(0);
    prfOpened?.clear();
  }
  return next;
}

export { setupSyncedVault as setupVault };

export async function removePasskeyWrap(
  bundle: KeyBundle,
  credentialId: string,
): Promise<KeyBundle> {
  const access = bundle.passkeyAccess;
  if (!access) throw new Error("パスキー解除が有効ではありません");
  if (!access.credentials.some(({ id }) => id === credentialId)) {
    throw new Error("指定されたパスキーが見つかりません");
  }
  const credentials = access.credentials.filter(({ id }) => id !== credentialId);
  if (credentials.length === 0) throw new Error("最後の有効なパスキーは削除できません");
  return v.parse(keyBundleSchema, {
    ...bundle,
    passkeyAccess: { ...access, credentials },
  });
}

async function buildAccessCredentials(params: {
  bundleId: string;
  version: number;
  raw: Uint8Array;
  existing: NonNullable<KeyBundle["passkeyAccess"]>["credentials"];
  credential?: PasskeyKey;
  replaceCredentials?: boolean;
}) {
  const base = params.replaceCredentials
    ? []
    : params.existing.filter(({ id }) => id !== params.credential?.id);
  if (!params.credential) return base;
  return [
    ...base,
    {
      id: params.credential.id,
      key: await seal(
        params.credential.key,
        params.raw,
        accessAAD(params.bundleId, params.credential.id, params.version),
      ),
    },
  ];
}

function parseAccessTarget(
  target?: PasskeyKey | { credential?: PasskeyKey; replaceCredentials?: boolean },
) {
  if (!target) return { credential: undefined, replaceCredentials: false };
  if ("key" in target) return { credential: target, replaceCredentials: false };
  return {
    credential: target.credential,
    replaceCredentials: Boolean(target.replaceCredentials),
  };
}

async function buildMigratedPasskeyBundle(params: {
  bundle: KeyBundle;
  recovery: CryptoKey;
  raw: Uint8Array;
  credential?: PasskeyKey;
  replaceCredentials: boolean;
}) {
  const { bundle, recovery, raw, credential, replaceCredentials } = params;
  const access = bundle.passkeyAccess;
  const version = access?.keyVersion ?? 1;
  const credentials = await buildAccessCredentials({
    bundleId: bundle.id,
    version,
    raw,
    existing: access?.credentials ?? [],
    credential,
    replaceCredentials,
  });
  return v.parse(keyBundleSchema, {
    ...bundle,
    kdf: null,
    vaults: access ? bundle.vaults : await rewrapVaults(bundle, recovery, await aes(raw)),
    passkeyAccess: {
      v: 1,
      keyVersion: version,
      recovery:
        access?.recovery ?? (await seal(recovery, raw, accessAAD(bundle.id, null, version))),
      credentials,
    },
  });
}

export async function enableDeviceKeyAccess(
  bundle: KeyBundle,
  recoveryKey: string,
  current: Unlocked,
  target?: PasskeyKey | { credential?: PasskeyKey; replaceCredentials?: boolean },
) {
  const { credential, replaceCredentials } = parseAccessTarget(target);
  const recovery = await recoveryWrappingKey(recoveryKey);
  const access = bundle.passkeyAccess;
  const raw = access
    ? await accessKeyBytes(recovery, access.recovery, {
        bundleId: bundle.id,
        credentialId: null,
        keyVersion: access.keyVersion ?? 1,
      })
    : random();
  try {
    const next = await buildMigratedPasskeyBundle({
      bundle,
      recovery,
      raw,
      credential,
      replaceCredentials,
    });
    const candidate = await unlockWithAccessKey(next, raw);
    try {
      await verifyKeysMatch(next, candidate, current, itemKey);
    } finally {
      candidate.clear();
    }
    const recoveryPublicKey = await deriveRecoveryPublicKey(recoveryKey, bundle.id);
    return { bundle: next, vakBytes: new Uint8Array(raw), recoveryPublicKey };
  } finally {
    raw.fill(0);
  }
}

async function assertVaultRecoveryMatch(
  bundle: KeyBundle,
  vaultId: string,
  rk: CryptoKey,
  oldVak: Uint8Array,
) {
  const vault = bundle.vaults.find((entry) => entry.id === vaultId);
  if (!vault) throw new Error("保管庫が見つかりません");
  const identity = { bundleId: bundle.id, vaultId };
  const oldVmk = await unwrapVaultKey(await aes(oldVak), identity, vault, "master");
  try {
    const recovered = await unwrapVaultKey(rk, identity, vault, "recovery");
    try {
      if (!recovered.every((byte, i) => byte === oldVmk[i])) {
        throw new Error("復旧キーが保管庫の鍵と一致しません");
      }
    } finally {
      recovered.fill(0);
    }
  } finally {
    oldVmk.fill(0);
  }
  return vault;
}

export async function rotateVaultWithNewAccessKey(
  input: unknown,
  vaultId: string,
  recoveryKey: string,
  credential?: PasskeyKey,
) {
  const bundle = v.parse(keyBundleSchema, input);
  const access = bundle.passkeyAccess;
  if (!access) throw new Error("パスキー解除が有効ではありません");
  const rk = await recoveryWrappingKey(recoveryKey);
  const currentVersion = access.keyVersion ?? 1;
  const oldVak = await accessKeyBytes(rk, access.recovery, {
    bundleId: bundle.id,
    credentialId: null,
    keyVersion: currentVersion,
  });
  let vault;
  try {
    vault = await assertVaultRecoveryMatch(bundle, vaultId, rk, oldVak);
  } finally {
    oldVak.fill(0);
  }
  const newVmk = random();
  const newVak = random();
  const nextVaultVersion = vault.keyVersion + 1;
  const nextAccessVersion = currentVersion + 1;
  try {
    const vakKey = await aes(newVak);
    const updatedVault = {
      ...vault,
      keyVersion: nextVaultVersion,
      master: await seal(vakKey, newVmk, wrapAAD(bundle.id, vaultId, nextVaultVersion, "master")),
      recovery: await seal(rk, newVmk, wrapAAD(bundle.id, vaultId, nextVaultVersion, "recovery")),
      previous: [
        ...vault.previous,
        { keyVersion: vault.keyVersion, master: vault.master, recovery: vault.recovery },
      ],
    };
    const withRotatedVault = {
      ...bundle,
      vaults: bundle.vaults.map((entry) => (entry.id === vaultId ? updatedVault : entry)),
    };
    const rewrappedVaults = await rewrapVaults(withRotatedVault, rk, vakKey);
    const credentials = credential
      ? [
          {
            id: credential.id,
            key: await seal(
              credential.key,
              newVak,
              accessAAD(bundle.id, credential.id, nextAccessVersion),
            ),
          },
        ]
      : [];
    const next = v.parse(keyBundleSchema, {
      ...withRotatedVault,
      vaults: rewrappedVaults,
      passkeyAccess: {
        v: 1,
        keyVersion: nextAccessVersion,
        recovery: await seal(rk, newVak, accessAAD(bundle.id, null, nextAccessVersion)),
        credentials,
      },
    });
    return { bundle: next, vakBytes: new Uint8Array(newVak), accessKeyVersion: nextAccessVersion };
  } finally {
    newVmk.fill(0);
    newVak.fill(0);
  }
}
