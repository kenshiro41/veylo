import * as v from "valibot";
import {
  keyHistorySegmentSchema,
  type KeyHistoryHead,
  type KeyHistorySegment,
} from "@veylo/shared/key-history";
import { type LocalStore } from "@veylo/storage";

function historyKey(vaultId: string, { keyVersion, digest }: KeyHistoryHead) {
  return `keyHistory:${vaultId}:${keyVersion}:${digest}`;
}

export async function writeKeyHistory(store: LocalStore, segments: readonly KeyHistorySegment[]) {
  if (segments.length === 0) return;
  await store.meta.bulkPut(
    segments.map((segment) => ({
      key: historyKey(segment.vaultId, segment.head),
      value: segment,
    })),
  );
}

export const readKeyHistory =
  (store: LocalStore) => async (vaultId: string, head: KeyHistoryHead) =>
    (await store.meta.get(historyKey(vaultId, head)))?.value;

export async function collectKeyHistory(store: LocalStore, heads: KeyHistorySegment[]) {
  const archive: KeyHistorySegment[] = [];
  const load = readKeyHistory(store);
  for (const head of heads) {
    let ref = head.previous;
    while (ref) {
      const segment = v.parse(keyHistorySegmentSchema, await load(head.vaultId, ref));
      if (
        segment.head.keyVersion !== ref.keyVersion ||
        segment.head.digest !== ref.digest ||
        segment.vaultId !== head.vaultId ||
        segment.kind !== head.kind
      ) {
        throw new Error("鍵履歴が一致しません");
      }
      archive.push(segment);
      ref = segment.previous;
    }
  }
  return archive;
}

export function fetchKeyHistory(
  store: LocalStore,
  options: {
    kind: KeyHistorySegment["kind"];
    page: (vaultId: string, generation: number) => Promise<KeyHistorySegment[]>;
  },
) {
  const readLocal = readKeyHistory(store);
  const loaded = new Map<string, KeyHistorySegment>();
  const visited = new Set<string>();
  const used: KeyHistorySegment[] = [];
  const load = async (vaultId: string, head: KeyHistoryHead) => {
    const key = historyKey(vaultId, head);
    visited.add(key);
    const local = await readLocal(vaultId, head);
    if (local) return local;
    if (!loaded.has(key)) {
      for (const segment of await options.page(vaultId, head.keyVersion)) {
        if (segment.vaultId === vaultId && segment.kind === options.kind) {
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
    visited: (vaultId: string, head: KeyHistoryHead) => visited.has(historyKey(vaultId, head)),
  };
}
