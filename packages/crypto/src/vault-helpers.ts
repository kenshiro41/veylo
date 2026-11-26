import * as vb from "valibot";
import { type Envelope, type KeyBundle, keyBundleSchema } from "@veylo/shared";
import { aes, decode, open, seal, type Unlocked } from "./primitives";

export type PasskeyKey = { id: string; key: CryptoKey };

export const wrapAAD = (bundleId: string, vaultId: string, version: number, purpose: string) =>
  JSON.stringify(["veylo", 1, "vmk", bundleId, vaultId, version, purpose]);

export const accessAAD = (bundleId: string, credentialId: string | null, keyVersion = 1) =>
  keyVersion > 1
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
  { bundleId, vaultId }: { bundleId: string; vaultId: string },
  wrapped: KeyBundle["vaults"][number]["previous"][number],
  purpose: "master" | "recovery",
) {
  const raw = await open(
    key,
    wrapped[purpose],
    wrapAAD(bundleId, vaultId, wrapped.keyVersion, purpose),
  );
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の鍵の長さが不正です");
}

export async function unlockVaultKeys(
  keys: Unlocked,
  { bundleId, key, recovery }: { bundleId: string; key: CryptoKey; recovery: boolean },
  vault: KeyBundle["vaults"][number],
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

export async function unlockWithKey(bundle: KeyBundle, key: CryptoKey, recovery = false) {
  const keys: Unlocked = new Map();
  try {
    for (const vault of bundle.vaults)
      await unlockVaultKeys(keys, { bundleId: bundle.id, key, recovery }, vault);
    return keys;
  } catch (error) {
    keys.clear();
    throw error;
  }
}

export async function accessKeyBytes(
  key: CryptoKey,
  envelope: Envelope,
  target: { bundleId: string; credentialId: string | null; keyVersion?: number },
) {
  const raw = await open(
    key,
    envelope,
    accessAAD(target.bundleId, target.credentialId, target.keyVersion ?? 1),
  );
  if (raw.length === 32) return raw;
  raw.fill(0);
  throw new Error("保管庫の解除鍵の長さが不正です");
}

export async function rewrapVaults(bundle: KeyBundle, recovery: CryptoKey, next: CryptoKey) {
  return Promise.all(
    bundle.vaults.map(async (vault) => {
      const rewrap = async (wrapped: (typeof vault.previous)[number]) => {
        const raw = await unwrapVaultKey(
          recovery,
          { bundleId: bundle.id, vaultId: vault.id },
          wrapped,
          "recovery",
        );
        try {
          return {
            ...wrapped,
            master: await seal(
              next,
              raw,
              wrapAAD(bundle.id, vault.id, wrapped.keyVersion, "master"),
            ),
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

export async function verifyKeysMatch(
  bundle: KeyBundle,
  candidate: Unlocked,
  current: Unlocked,
  getItemKey: (keys: Unlocked, item: { vaultId: string; keyVersion: number }) => CryptoKey,
) {
  for (const vault of bundle.vaults) {
    for (const { keyVersion } of [...vault.previous, vault]) {
      const ref = { vaultId: vault.id, keyVersion };
      const test = await seal(getItemKey(current, ref), new Uint8Array(0), "veylo:access-test");
      await open(getItemKey(candidate, ref), test, "veylo:access-test");
    }
  }
}

export function parseBundle(input: unknown): KeyBundle {
  return vb.parse(keyBundleSchema, input);
}
