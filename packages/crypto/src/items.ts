import * as v from "valibot";
import { encryptedItemSchema, type EncryptedItem, type Envelope } from "@veylo/shared";
import { decodeItemPayload, encodeItemPayload } from "./payload";
import { encoder, random, aes, seal, open } from "./primitives";

const itemAAD = (
  e: Pick<
    EncryptedItem,
    "id" | "vaultId" | "revisionId" | "keyVersion" | "updatedAt" | "deleted" | "navigation"
  >,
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
    ...(e.navigation?.purged ? ["purged"] : []),
  ]);
type PageMetadataRef = Pick<EncryptedItem, "id" | "vaultId" | "keyVersion" | "deleted">;
const pageMetadataAAD = (ref: PageMetadataRef, purged?: true) =>
  JSON.stringify([
    "veylo",
    1,
    "page-navigation",
    ref.vaultId,
    ref.id,
    ref.keyVersion,
    ref.deleted,
    ...(purged ? ["purged"] : []),
  ]);
export function encryptPageMetadata(
  key: CryptoKey,
  ref: PageMetadataRef,
  value: unknown,
  purged?: true,
) {
  return seal(key, encoder.encode(JSON.stringify(value)), pageMetadataAAD(ref, purged));
}
export async function decryptPageMetadata(
  key: CryptoKey,
  ref: PageMetadataRef & { navigation: Envelope & { purged?: true } },
): Promise<unknown> {
  return JSON.parse(
    new TextDecoder().decode(
      await open(key, ref.navigation, pageMetadataAAD(ref, ref.navigation.purged)),
    ),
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
    navigation?: EncryptedItem["navigation"],
  ]
): Promise<EncryptedItem> {
  const meta = {
    id,
    vaultId,
    revisionId: crypto.randomUUID(),
    cryptoVersion: 1 as const,
    keyVersion,
    updatedAt: Date.now(),
    ...(navigation ? { navigation } : {}),
    deleted,
  };
  const raw = random();
  let payload: Uint8Array | undefined;
  try {
    const key = await aes(raw);
    payload = encodeItemPayload(value);
    return v.parse(encryptedItemSchema, {
      ...meta,
      wrappedKey: await seal(vmk, raw, itemAAD(meta, "item-key")),
      content: await seal(key, payload, itemAAD(meta, "content")),
    });
  } finally {
    raw.fill(0);
    payload?.fill(0);
  }
}
export async function decryptItem(vmk: CryptoKey, input: unknown): Promise<unknown> {
  const e = v.parse(encryptedItemSchema, input);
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
