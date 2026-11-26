import * as vb from "valibot";
import { encryptedItemSchema, type EncryptedItem, type Envelope } from "@veylo/shared";
import { decodeItemPayload, encodeItemPayload } from "./payload";
import { encoder, random, aes, seal, open } from "./primitives";

const itemAAD = (
  e: Pick<EncryptedItem, "id" | "vaultId" | "revisionId" | "keyVersion" | "updatedAt" | "deleted">,
  purpose: string,
) =>
  JSON.stringify([
    "veylo",
    1,
    purpose,
    e.vaultId,
    e.id,
    e.revisionId,
    e.keyVersion,
    e.updatedAt,
    e.deleted,
  ]);
type PageMetadataRef = Pick<EncryptedItem, "id" | "vaultId" | "keyVersion" | "deleted">;
const pageMetadataAAD = (e: PageMetadataRef) =>
  JSON.stringify(["veylo", 1, "page-navigation", e.vaultId, e.id, e.keyVersion, e.deleted]);
export function encryptPageMetadata(key: CryptoKey, ref: PageMetadataRef, value: unknown) {
  return seal(key, encoder.encode(JSON.stringify(value)), pageMetadataAAD(ref));
}
export async function decryptPageMetadata(
  key: CryptoKey,
  ref: PageMetadataRef & { navigation: Envelope },
): Promise<unknown> {
  return JSON.parse(
    new TextDecoder().decode(await open(key, ref.navigation, pageMetadataAAD(ref))),
  );
}
export async function encryptItem(
  vmk: CryptoKey,
  ...[vaultId, keyVersion, id, value, deleted = false, navigation]: [
    vaultId: string,
    keyVersion: number,
    id: string,
    value: unknown,
    deleted?: boolean,
    navigation?: Envelope,
  ]
): Promise<EncryptedItem> {
  const meta = {
    id,
    vaultId,
    revisionId: crypto.randomUUID(),
    cryptoVersion: 1 as const,
    keyVersion,
    updatedAt: Date.now(),
    deleted,
  };
  const raw = random();
  let payload: Uint8Array | undefined;
  try {
    const key = await aes(raw);
    payload = encodeItemPayload(value);
    return vb.parse(encryptedItemSchema, {
      ...meta,
      ...(navigation ? { navigation } : {}),
      wrappedKey: await seal(vmk, raw, itemAAD(meta, "item-key")),
      content: await seal(key, payload, itemAAD(meta, "content")),
    });
  } finally {
    raw.fill(0);
    payload?.fill(0);
  }
}
export async function decryptItem(vmk: CryptoKey, input: unknown): Promise<unknown> {
  const e = vb.parse(encryptedItemSchema, input);
  const raw = await open(vmk, e.wrappedKey, itemAAD(e, "item-key"));
  try {
    const decrypted = await open(await aes(raw), e.content, itemAAD(e, "content"));
    try {
      return decodeItemPayload(decrypted);
    } finally {
      decrypted.fill(0);
    }
  } finally {
    raw.fill(0);
  }
}
