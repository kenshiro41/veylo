import { type Envelope, type KeyBundle } from "@veylo/shared";
import { type KeyHistoryHead } from "@veylo/shared/key-history";
import { openKeyHistory } from "./key-history";
import { aes, decode, itemKey, open, seal, type Unlocked } from "./primitives";

export type PasskeyKey = { id: string; key: CryptoKey };

type Vault = KeyBundle["vaults"][number];
type HistoryBinding = Pick<Vault, "history" | "legacyRecovery">;
export type PersonalHistoryReader = (vaultId: string, head: KeyHistoryHead) => Promise<unknown>;

export function wrapAAD(
  { bundleId, vaultId }: { bundleId: string; vaultId: string },
  version: number,
  purpose: string,
  binding?: HistoryBinding,
) {
  const identity = ["veylo", 1, "vmk", bundleId, vaultId, version, purpose];
  if (!binding?.history) return JSON.stringify(identity);
  return JSON.stringify([
    ...identity,
    binding.history.head.digest,
    binding.legacyRecovery?.map(({ keyVersion, recovery }) => [
      keyVersion,
      recovery.iv,
      recovery.data,
    ]),
  ]);
}

export const accessAAD = (
  bundleId: string,
  credentialId: string | null,
  keyVersion = 1,
  recoveryVersion = 1,
) =>
  recoveryVersion > 1
    ? JSON.stringify([
        "veylo",
        1,
        "vault-access",
        bundleId,
        credentialId,
        keyVersion,
        recoveryVersion,
      ])
    : keyVersion > 1
      ? JSON.stringify(["veylo", 1, "vault-access", bundleId, credentialId, keyVersion])
      : JSON.stringify(["veylo", 1, "vault-access", bundleId, credentialId]);

export async function recoveryWrappingKey(secret: string) {
  const normalized = secret.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(normalized)) throw new Error("復旧キーの形式を確認してください");
  const raw = decode(normalized);
  try {
    return await aes(raw);
  } finally {
    raw.fill(0);
  }
}

export async function unwrapVaultKey(
  key: CryptoKey,
  identity: { bundleId: string; vaultId: string },
  wrapped: Vault["previous"][number] & HistoryBinding,
  purpose: "master" | "recovery",
) {
  const raw = await open(
    key,
    wrapped[purpose],
    wrapAAD(identity, wrapped.keyVersion, purpose, wrapped),
  );
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の鍵の長さが不正です");
}

async function unlockVaultKeys(
  keys: Unlocked,
  { bundleId, key, recovery }: { bundleId: string; key: CryptoKey; recovery: boolean },
  vault: Vault,
) {
  for (const wrapped of [...vault.previous, vault]) {
    const raw = await unwrapVaultKey(
      key,
      { bundleId, vaultId: vault.id },
      wrapped,
      recovery ? "recovery" : "master",
    );
    try {
      const vmk = await aes(raw);
      keys.set(`${vault.id}:${wrapped.keyVersion}`, vmk);
      if (wrapped.keyVersion === vault.keyVersion) keys.set(vault.id, vmk);
    } finally {
      raw.fill(0);
    }
  }
}

async function unlockVaultHistory(keys: Unlocked, vault: Vault, load?: PersonalHistoryReader) {
  const head = vault.history;
  if (!head) return;
  const history = await openKeyHistory(
    itemKey(keys, { vaultId: vault.id, keyVersion: vault.keyVersion }),
    { kind: "personal", vaultId: vault.id },
    head.head,
    async (ref) => (ref.keyVersion === head.head.keyVersion ? head : load?.(vault.id, ref)),
  );
  for (const [keyVersion, historical] of history) keys.set(`${vault.id}:${keyVersion}`, historical);
}

export async function unlockWithKey(
  bundle: KeyBundle,
  key: CryptoKey,
  recovery = false,
  load?: PersonalHistoryReader,
) {
  const keys: Unlocked = new Map();
  try {
    for (const vault of bundle.vaults) {
      await unlockVaultKeys(keys, { bundleId: bundle.id, key, recovery }, vault);
      await unlockVaultHistory(keys, vault, load);
    }
    return keys;
  } catch (error) {
    keys.clear();
    throw error;
  }
}

export async function accessKeyBytes(
  key: CryptoKey,
  envelope: Envelope,
  target: {
    bundleId: string;
    credentialId: string | null;
    keyVersion?: number;
    recoveryVersion?: number;
  },
) {
  const raw = await open(
    key,
    envelope,
    accessAAD(target.bundleId, target.credentialId, target.keyVersion ?? 1, target.recoveryVersion),
  );
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の解除鍵の長さが不正です");
}

async function replaceLegacyRecovery(
  vault: Vault,
  identity: { bundleId: string; vaultId: string },
  recovery: CryptoKey,
  replacement: CryptoKey,
) {
  if (!vault.legacyRecovery) return;
  // These pre-segment envelopes use the original AAD. Their ciphertexts are
  // authenticated by both current VMK wraps, which must be rebuilt together.
  return Promise.all(
    vault.legacyRecovery.map(async ({ keyVersion, recovery: envelope }) => {
      const aad = wrapAAD(identity, keyVersion, "recovery");
      const raw = await open(recovery, envelope, aad);
      try {
        if (raw.length !== 32) throw new Error("保管庫の鍵の長さが不正です");
        return { keyVersion, recovery: await seal(replacement, raw, aad) };
      } finally {
        raw.fill(0);
      }
    }),
  );
}

export async function rewrapVaults(
  bundle: KeyBundle,
  recovery: CryptoKey,
  next: CryptoKey,
  replacement?: CryptoKey,
) {
  return Promise.all(
    bundle.vaults.map(async (vault) => {
      const identity = { bundleId: bundle.id, vaultId: vault.id };
      const legacyRecovery = replacement
        ? await replaceLegacyRecovery(vault, identity, recovery, replacement)
        : vault.legacyRecovery;
      const rewrap = async (wrapped: Vault["previous"][number] & HistoryBinding) => {
        const raw = await unwrapVaultKey(recovery, identity, wrapped, "recovery");
        try {
          const { keyVersion } = wrapped;
          const binding = wrapped.history
            ? { history: wrapped.history, legacyRecovery }
            : undefined;
          return {
            ...wrapped,
            ...binding,
            master: await seal(next, raw, wrapAAD(identity, keyVersion, "master", binding)),
            recovery: replacement
              ? await seal(replacement, raw, wrapAAD(identity, keyVersion, "recovery", binding))
              : wrapped.recovery,
          };
        } finally {
          raw.fill(0);
        }
      };
      return {
        ...vault,
        ...(await rewrap(vault)),
        previous: await Promise.all(vault.previous.map(rewrap)),
      };
    }),
  );
}

export async function verifyRecoveryWraps(bundle: KeyBundle, recovery: CryptoKey, vak: Uint8Array) {
  const candidate: Unlocked = new Map();
  try {
    for (const vault of bundle.vaults) {
      await unlockVaultKeys(
        candidate,
        { bundleId: bundle.id, key: recovery, recovery: true },
        vault,
      );
    }
    await verifyVaultWraps(bundle, vak, candidate);
  } finally {
    candidate.clear();
  }
}

export async function verifyVaultWraps(bundle: KeyBundle, vak: Uint8Array, current: Unlocked) {
  const key = await aes(vak);
  for (const vault of bundle.vaults) {
    const candidate: Unlocked = new Map();
    await unlockVaultKeys(candidate, { bundleId: bundle.id, key, recovery: false }, vault);
    for (const { keyVersion } of [...vault.previous, vault]) {
      const ref = { vaultId: vault.id, keyVersion };
      const test = await seal(itemKey(current, ref), new Uint8Array(0), "veylo:access-test");
      await open(itemKey(candidate, ref), test, "veylo:access-test");
    }
  }
}
