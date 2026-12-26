import { type KeyBundle } from "@veylo/shared";
import { MAX_LEGACY_KEYS } from "@veylo/shared/key-history";
import { sealKeyHistorySegment } from "./key-history";
import { unwrapVaultKey } from "./vault-helpers";

type Vault = KeyBundle["vaults"][number];

async function assertRecoveryMatch(
  key: CryptoKey,
  identity: { bundleId: string; vaultId: string },
  wrapped: Vault["previous"][number],
  expected: Uint8Array,
) {
  const raw = await unwrapVaultKey(key, identity, wrapped, "recovery");
  try {
    if (!raw.every((byte, index) => byte === expected[index])) {
      throw new Error("復旧キーが保管庫の鍵と一致しません");
    }
  } finally {
    raw.fill(0);
  }
}

export async function retireVaultKeys(
  vault: Vault,
  identity: { bundleId: string; vaultId: string },
  keys: { master: CryptoKey; recovery: CryptoKey; next: CryptoKey },
): Promise<Pick<Vault, "previous" | "history" | "legacyRecovery">> {
  const current = { keyVersion: vault.keyVersion, master: vault.master, recovery: vault.recovery };
  const useSegments = Boolean(vault.history) || vault.previous.length >= MAX_LEGACY_KEYS - 1;
  const retiring = useSegments ? [...vault.previous, vault] : [vault];
  const retired = new Map<number, Uint8Array>();
  try {
    for (const wrapped of retiring) {
      const raw = await unwrapVaultKey(keys.master, identity, wrapped, "master");
      retired.set(wrapped.keyVersion, raw);
      await assertRecoveryMatch(keys.recovery, identity, wrapped, raw);
    }
    if (!useSegments) return { previous: [...vault.previous, current] };
    const history = await sealKeyHistorySegment(
      keys.next,
      {
        kind: "personal",
        vaultId: vault.id,
        keyVersion: vault.keyVersion + 1,
        previous: vault.history?.head ?? null,
      },
      retired,
    );
    return {
      history,
      previous: [],
      legacyRecovery:
        vault.legacyRecovery ??
        [...vault.previous, current]
          .map(({ keyVersion, recovery }) => ({ keyVersion, recovery }))
          .toSorted((a, b) => a.keyVersion - b.keyVersion),
    };
  } finally {
    for (const raw of retired.values()) raw.fill(0);
  }
}
