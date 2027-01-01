import * as v from "valibot";
import { envelopeSchema, type Envelope, type EncryptedItem } from "@veylo/shared";
const AES_KEY_BYTES = 32;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BITS = 128;

export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function encode(bytes: Uint8Array) {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decode(value: string) {
  if (typeof value !== "string" || /[^A-Za-z0-9_-]/.test(value)) {
    throw new Error("Base64url 形式が不正です");
  }
  // atob rejects length 1 mod 4, but ignores unused bits in the final sextet.
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const unusedBits = ((value.length % 4) * 6) % 8;
  if (BASE64URL.indexOf(value.charAt(value.length - 1)) & ((1 << unusedBits) - 1)) {
    bytes.fill(0);
    throw new Error("Base64url 形式が不正です");
  }
  return bytes;
}
export const random = (length = AES_KEY_BYTES) => crypto.getRandomValues(new Uint8Array(length));
export async function aes(bytes: Uint8Array | string) {
  const raw = typeof bytes === "string" ? decode(bytes) : new Uint8Array(bytes);
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}
export async function seal(key: CryptoKey, bytes: Uint8Array, aad: string): Promise<Envelope> {
  const iv = random(AES_GCM_IV_BYTES);
  const plaintext = new Uint8Array(bytes);
  try {
    return {
      v: 1,
      iv: encode(iv),
      data: encode(
        new Uint8Array(
          await crypto.subtle.encrypt(
            {
              name: "AES-GCM",
              iv,
              additionalData: encoder.encode(aad),
              tagLength: AES_GCM_TAG_BITS,
            },
            key,
            plaintext,
          ),
        ),
      ),
    };
  } finally {
    plaintext.fill(0);
  }
}
export async function open(key: CryptoKey, input: unknown, aad: string) {
  const result = v.safeParse(envelopeSchema, input);
  if (!result.success) throw new Error("暗号形式が不正です");
  return openEnvelope(key, result.output, aad);
}

// Callers validate envelope size and encoding at their respective format boundaries.
export async function openEnvelope(key: CryptoKey, envelope: Envelope, aad: string) {
  const iv = decode(envelope.iv);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: AES_GCM_TAG_BITS },
      key,
      decode(envelope.data),
    ),
  );
}
export type Unlocked = Map<string, CryptoKey>;
export function retiredKeyVersions(keys: Unlocked, vaultId: string, current: number) {
  const prefix = `${vaultId}:`;
  return [...keys.keys()]
    .filter((key) => key.startsWith(prefix))
    .map((key) => Number(key.slice(prefix.length)))
    .filter((version) => version < current)
    .toSorted((a, b) => b - a);
}
export function itemKey(keys: Unlocked, item: Pick<EncryptedItem, "vaultId" | "keyVersion">) {
  const key =
    keys.get(`${item.vaultId}:${item.keyVersion}`) ??
    (item.keyVersion === 1 ? keys.get(item.vaultId) : undefined);
  if (!key) throw new Error("鍵の更新が必要です。同期後に保管庫を解除してください。");
  return key;
}
