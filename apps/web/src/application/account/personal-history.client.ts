import {
  collectKeyHistory,
  fetchKeyHistory,
  readKeyHistory,
  writeKeyHistory,
} from "@/application/key-history.client";
import { api } from "@veylo/api-client";
import { type PersonalHistoryReader } from "@veylo/crypto";
import { type KeyBundle } from "@veylo/shared";
import { type KeyHistorySegment } from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

export { readKeyHistory as readPersonalHistory };

export function writePersonalHistory(
  store: LocalStore,
  bundle: KeyBundle,
  loaded: readonly KeyHistorySegment[],
) {
  const heads = bundle.vaults.flatMap(({ history }) => (history ? [history] : []));
  return writeKeyHistory(store, [...loaded, ...heads]);
}

export function collectPersonalHistory(store: LocalStore, bundle: KeyBundle) {
  return collectKeyHistory(
    store,
    bundle.vaults.flatMap(({ history }) => (history ? [history] : [])),
  );
}

function assertContinues(
  { local, next }: { local: KeyBundle | undefined; next: KeyBundle },
  visited: ReturnType<typeof fetchKeyHistory>["visited"],
) {
  for (const vault of local?.vaults ?? []) {
    if (!vault.history) continue;
    const updated = next.vaults.find(({ id }) => id === vault.id);
    if (updated?.keyVersion !== vault.keyVersion && !visited(vault.id, vault.history.head)) {
      throw new Error("鍵履歴の差し替えを検出しました");
    }
  }
}

export async function openPersonalHistory<T extends { opened: Map<string, CryptoKey> }>(
  store: LocalStore,
  bundles: { local: KeyBundle | undefined; next: KeyBundle; pending: boolean },
  open: (load: PersonalHistoryReader) => Promise<T>,
) {
  const candidate = bundles.pending
    ? fetchKeyHistory(store, { kind: "personal", page: api.v1.keys.history })
    : undefined;
  const result = await open(candidate?.load ?? readKeyHistory(store));
  try {
    if (candidate) assertContinues(bundles, candidate.visited);
    return { ...result, history: candidate?.used };
  } catch (error) {
    result.opened.clear();
    throw error;
  }
}
