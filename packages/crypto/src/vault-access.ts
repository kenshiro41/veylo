import * as v from "valibot";
import { type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { deriveRecoveryPublicKey } from "./device-keys";
import { aes, random, seal, type Unlocked } from "./primitives";
import {
  accessAAD,
  accessKeyBytes,
  type PasskeyKey,
  type PersonalHistoryReader,
  recoveryWrappingKey,
  rewrapVaults,
  unlockWithKey,
  verifyRecoveryWraps,
  verifyVaultWraps,
  wrapAAD,
} from "./vault-helpers";
import { retireVaultKeys } from "./vault-history";

export async function setupSyncedVault(recoveryKey: string, credential?: PasskeyKey) {
  const id = crypto.randomUUID();
  const vid = crypto.randomUUID();
  const vak = random();
  const vmk = random();
  try {
    const rk = await recoveryWrappingKey(recoveryKey);
    const vakKey = await aes(vak);
    const identity = { bundleId: id, vaultId: vid };
    const vault = {
      id: vid,
      kind: "notes" as const,
      keyVersion: 1,
      previous: [],
      master: await seal(vakKey, vmk, wrapAAD(identity, 1, "master")),
      recovery: await seal(rk, vmk, wrapAAD(identity, 1, "recovery")),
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

export async function unlockWithAccessKey(
  bundle: KeyBundle,
  vakBytes: Uint8Array,
  load?: PersonalHistoryReader,
) {
  if (vakBytes.length !== 32) throw new Error("保管庫の解除鍵の長さが不正です");
  return unlockWithKey(bundle, await aes(vakBytes), false, load);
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
    recoveryVersion: access.recoveryVersion,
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
  await verifyVaultWraps(next, vakBytes, current);
  const unwrappedVak = await unwrapAccessKeyWithPasskey(next, credential);
  try {
    await verifyVaultWraps(next, unwrappedVak, current);
  } finally {
    unwrappedVak.fill(0);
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
      ...(access?.recoveryVersion === undefined ? {} : { recoveryVersion: access.recoveryVersion }),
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
        recoveryVersion: access.recoveryVersion,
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
    await verifyVaultWraps(next, raw, current);
    const recoveryPublicKey = await deriveRecoveryPublicKey(recoveryKey, bundle.id);
    return { bundle: next, vakBytes: new Uint8Array(raw), recoveryPublicKey };
  } finally {
    raw.fill(0);
  }
}

export type RotationRecovery = string | { recoveryKey: string; nextRecoveryKey: string };

async function prepareVaultRotation(bundle: KeyBundle, recovery: RotationRecovery) {
  const access = bundle.passkeyAccess;
  if (!access) throw new Error("パスキー解除が有効ではありません");
  const recoveryKey = typeof recovery === "string" ? recovery : recovery.recoveryKey;
  const oldVak = await unwrapAccessKeyWithRecovery(bundle, recoveryKey);
  try {
    const oldMaster = await aes(oldVak);
    const rk = await recoveryWrappingKey(recoveryKey);
    const currentVersion = access.keyVersion ?? 1;
    const recoveryVersion = access.recoveryVersion;
    if (typeof recovery === "string") {
      return { bundle, oldMaster, rk, currentVersion, recoveryVersion };
    }
    if (recovery.nextRecoveryKey.trim() === recoveryKey.trim()) {
      throw new Error("現在と異なる復旧キーが必要です");
    }
    await verifyRecoveryWraps(bundle, rk, oldVak);
    const replacement = await recoveryWrappingKey(recovery.nextRecoveryKey);
    const vaults = await rewrapVaults(bundle, rk, oldMaster, replacement);
    return {
      bundle: { ...bundle, vaults },
      oldMaster,
      rk: replacement,
      currentVersion,
      recoveryVersion: (recoveryVersion ?? 1) + 1,
    };
  } finally {
    oldVak.fill(0);
  }
}

export async function rotateVaultWithNewAccessKey(
  input: unknown,
  vaultId: string,
  recovery: RotationRecovery,
  credential?: PasskeyKey,
) {
  const { bundle, oldMaster, rk, currentVersion, recoveryVersion } = await prepareVaultRotation(
    v.parse(keyBundleSchema, input),
    recovery,
  );
  const vault = bundle.vaults.find((entry) => entry.id === vaultId);
  if (!vault) throw new Error("保管庫が見つかりません");
  const newVmk = random();
  const newVak = random();
  const nextVaultVersion = vault.keyVersion + 1;
  const nextAccessVersion = currentVersion + 1;
  try {
    const vakKey = await aes(newVak);
    const identity = { bundleId: bundle.id, vaultId };
    const history = await retireVaultKeys(vault, identity, {
      master: oldMaster,
      recovery: rk,
      next: await aes(newVmk),
    });
    const updatedVault = {
      ...vault,
      ...history,
      keyVersion: nextVaultVersion,
      master: await seal(vakKey, newVmk, wrapAAD(identity, nextVaultVersion, "master", history)),
      recovery: await seal(rk, newVmk, wrapAAD(identity, nextVaultVersion, "recovery", history)),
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
        ...(recoveryVersion === undefined ? {} : { recoveryVersion }),
        recovery: await seal(
          rk,
          newVak,
          accessAAD(bundle.id, null, nextAccessVersion, recoveryVersion),
        ),
        credentials,
      },
    });
    if (typeof recovery !== "string") {
      const recovered = await unwrapAccessKeyWithRecovery(next, recovery.nextRecoveryKey);
      try {
        await verifyRecoveryWraps(next, rk, recovered);
      } finally {
        recovered.fill(0);
      }
    }
    return { bundle: next, vakBytes: new Uint8Array(newVak), accessKeyVersion: nextAccessVersion };
  } finally {
    newVmk.fill(0);
    newVak.fill(0);
  }
}
