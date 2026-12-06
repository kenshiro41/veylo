import * as v from "valibot";
import {
  keyHistorySegmentSchema,
  MAX_LEGACY_KEYS,
  type KeyHistoryHead,
  type KeyHistorySegment,
} from "@veylo/shared/key-history";
import { aes, encode, encoder, open, seal } from "./primitives";

type Scope = Pick<KeyHistorySegment, "kind" | "vaultId">;
type Header = Scope & Pick<KeyHistorySegment, "keyVersions" | "previous"> & { keyVersion: number };

function historyAAD({ kind, vaultId, keyVersion, keyVersions, previous }: Header) {
  return JSON.stringify([
    "veylo",
    1,
    "vmk-history",
    kind,
    vaultId,
    keyVersion,
    keyVersions,
    previous ? [previous.keyVersion, previous.digest] : null,
  ]);
}

async function digestSegment(aad: string, { v: format, iv, data }: KeyHistorySegment["envelope"]) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    encoder.encode(JSON.stringify([aad, format, iv, data])),
  );
  return encode(new Uint8Array(digest));
}

export async function keyHistoryDigestMatches(segment: KeyHistorySegment) {
  const aad = historyAAD({ ...segment, keyVersion: segment.head.keyVersion });
  return (await digestSegment(aad, segment.envelope)) === segment.head.digest;
}

/** The current VMK opens its history segment. Only retired VMKs go into the payload. */
export async function sealKeyHistorySegment(
  currentKey: CryptoKey,
  header: Omit<Header, "keyVersions">,
  retired: ReadonlyMap<number, Uint8Array>,
): Promise<KeyHistorySegment> {
  const { kind, vaultId, keyVersion, previous } = header;
  if (retired.size > (previous ? 1 : MAX_LEGACY_KEYS)) throw new Error("鍵履歴が大きすぎます");
  const keyVersions = [...retired.keys()].toSorted((a, b) => a - b);
  const plaintext = new Uint8Array(32 * keyVersions.length);
  try {
    for (const [index, version] of keyVersions.entries()) {
      const key = retired.get(version);
      if (key?.length !== 32) throw new Error("過去の鍵の長さが不正です");
      plaintext.set(key, index * 32);
    }
    const aad = historyAAD({ ...header, keyVersions });
    const envelope = await seal(currentKey, plaintext, aad);
    return v.parse(keyHistorySegmentSchema, {
      v: 1,
      kind,
      vaultId,
      head: { keyVersion, digest: await digestSegment(aad, envelope) },
      keyVersions,
      previous,
      envelope,
    });
  } finally {
    plaintext.fill(0);
  }
}

/** Load and authenticate the chain before returning any retired keys to its caller. */
export async function openKeyHistory(
  currentKey: CryptoKey,
  scope: Scope,
  head: KeyHistoryHead,
  load: (head: KeyHistoryHead) => Promise<unknown>,
): Promise<Map<number, CryptoKey>> {
  const keys = new Map<number, CryptoKey>();
  let next: KeyHistoryHead | null = head;
  let key = currentKey;
  while (next) {
    const segment: KeyHistorySegment = v.parse(keyHistorySegmentSchema, await load(next));
    const { kind, vaultId, keyVersions, previous, envelope } = segment;
    const { keyVersion, digest } = next;
    if (
      kind !== scope.kind ||
      vaultId !== scope.vaultId ||
      segment.head.keyVersion !== keyVersion ||
      segment.head.digest !== digest
    ) {
      throw new Error("鍵履歴が一致しません");
    }
    const aad = historyAAD({ kind, vaultId, keyVersion, keyVersions, previous });
    if (!(await keyHistoryDigestMatches(segment))) throw new Error("鍵履歴が一致しません");
    const plaintext = await open(key, envelope, aad);
    try {
      for (const [index, version] of keyVersions.entries()) {
        key = await aes(plaintext.subarray(index * 32, (index + 1) * 32));
        keys.set(version, key);
      }
    } finally {
      plaintext.fill(0);
    }
    next = previous;
  }
  return keys;
}
