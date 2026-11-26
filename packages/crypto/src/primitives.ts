import { argon2id } from "hash-wasm";
import { kdfSchema, envelopeSchema, type Envelope, type EncryptedItem } from "@veylo/shared";
export const encoder = new TextEncoder();
export const encode = (bytes: Uint8Array) =>
  btoa(Array.from(bytes, (c) => String.fromCharCode(c)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
export const decode = (value: string) => {
  const bytes = Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
    c.charCodeAt(0),
  );
  if (encode(bytes) !== value) {
    bytes.fill(0);
    throw new Error("Base64url 形式が不正です");
  }
  return bytes;
};
export const random = (length = 32) => crypto.getRandomValues(new Uint8Array(length));
export async function aes(bytes: Uint8Array | string) {
  const raw = typeof bytes === "string" ? decode(bytes) : new Uint8Array(bytes);
  try {
    return await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
  } finally {
    raw.fill(0);
  }
}
export async function seal(key: CryptoKey, bytes: Uint8Array, aad: string): Promise<Envelope> {
  const iv = random(12);
  const plaintext = new Uint8Array(bytes);
  try {
    return {
      v: 1,
      iv: encode(iv),
      data: encode(
        new Uint8Array(
          await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: 128 },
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
  const result = envelopeSchema.safeParse(input);
  if (!result.success) throw new Error("暗号形式が不正です");
  const envelope = result.data;
  const iv = decode(envelope.iv);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(aad), tagLength: 128 },
      key,
      decode(envelope.data),
    ),
  );
}
export async function derive(password: string, input: unknown) {
  const result = kdfSchema.safeParse(input);
  if (!result.success) throw new Error("KDF パラメータが不正です");
  const kdf = result.data;
  const salt = decode(kdf.salt);
  if (salt.length !== 16) throw new Error("KDF パラメータが不正です");
  const raw = await argon2id({
    password,
    salt,
    memorySize: kdf.memory,
    iterations: kdf.iterations,
    parallelism: kdf.parallelism,
    hashLength: 32,
    outputType: "binary",
  });
  try {
    return await aes(raw);
  } finally {
    raw.fill(0);
  }
}
export type Unlocked = Map<string, CryptoKey>;
export function itemKey(keys: Unlocked, item: Pick<EncryptedItem, "vaultId" | "keyVersion">) {
  const key =
    keys.get(`${item.vaultId}:${item.keyVersion}`) ??
    (item.keyVersion === 1 ? keys.get(item.vaultId) : undefined);
  if (!key) throw new Error("鍵の更新が必要です。同期後に保管庫を解除してください。");
  return key;
}
