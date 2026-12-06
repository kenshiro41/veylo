import * as v from "valibot";
import { api } from "@veylo/api-client";
import { type PersonalHistoryReader } from "@veylo/crypto";
import { type KeyBundle } from "@veylo/shared";
import {
  keyHistorySegmentSchema,
  type KeyHistoryHead,
  type KeyHistorySegment,
} from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

function historyKey(vaultId: string, { keyVersion, digest }: KeyHistoryHead) {
  return `keyHistory:${vaultId}:${keyVersion}:${digest}`;
}

export async function writePersonalHistory(
  store: LocalStore,
  bundle: KeyBundle,
  loaded: readonly KeyHistorySegment[],
) {
  const heads = bundle.vaults.flatMap(({ history }) => (history ? [history] : []));
  await store.meta.bulkPut(
    [...loaded, ...heads].map((segment) => ({
      key: historyKey(segment.vaultId, segment.head),
      value: segment,
    })),
  );
}

export function readPersonalHistory(store: LocalStore): PersonalHistoryReader {
  return async (vaultId, head) => (await store.meta.get(historyKey(vaultId, head)))?.value;
}

export async function collectPersonalHistory(store: LocalStore, bundle: KeyBundle) {
  const archive: KeyHistorySegment[] = [];
  const load = readPersonalHistory(store);
  for (const vault of bundle.vaults) {
    let ref = vault.history?.previous;
    while (ref) {
      const segment = v.parse(keyHistorySegmentSchema, await load(vault.id, ref));
      if (
        segment.head.keyVersion !== ref.keyVersion ||
        segment.head.digest !== ref.digest ||
        segment.vaultId !== vault.id
      ) {
        throw new Error("鍵履歴が一致しません");
      }
      archive.push(segment);
      ref = segment.previous;
    }
  }
  return archive;
}

function fetchPersonalHistory(store: LocalStore) {
  const readLocal = readPersonalHistory(store);
  const loaded = new Map<string, KeyHistorySegment>();
  const visited = new Set<string>();
  const used: KeyHistorySegment[] = [];
  const load: PersonalHistoryReader = async (vaultId, head) => {
    const key = historyKey(vaultId, head);
    visited.add(key);
    const local = await readLocal(vaultId, head);
    if (local) return local;
    if (!loaded.has(key)) {
      for (const segment of await api.v1.keys.history(vaultId, head.keyVersion)) {
        if (segment.vaultId === vaultId && segment.kind === "personal") {
          loaded.set(historyKey(vaultId, segment.head), segment);
        }
      }
    }
    const segment = loaded.get(key);
    if (segment) used.push(segment);
    return segment;
  };
  return {
    load,
    used,
    assertContinues(previous: KeyBundle | undefined, next: KeyBundle) {
      for (const vault of previous?.vaults ?? []) {
        const candidate = next.vaults.find(({ id }) => id === vault.id);
        if (
          vault.history &&
          candidate?.keyVersion !== vault.keyVersion &&
          !visited.has(historyKey(vault.id, vault.history.head))
        ) {
          throw new Error("鍵履歴の差し替えを検出しました");
        }
      }
    },
  };
}

export async function openPersonalHistory<T extends { opened: Map<string, CryptoKey> }>(
  store: LocalStore,
  bundles: { local: KeyBundle | undefined; next: KeyBundle; pending: boolean },
  open: (load: PersonalHistoryReader) => Promise<T>,
) {
  const candidate = bundles.pending ? fetchPersonalHistory(store) : undefined;
  const result = await open(candidate?.load ?? readPersonalHistory(store));
  try {
    candidate?.assertContinues(bundles.local, bundles.next);
    return { ...result, history: candidate?.used };
  } catch (error) {
    result.opened.clear();
    throw error;
  }
}
