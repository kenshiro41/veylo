import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { PKCS8_ED25519_PREFIX } from "./legacy-auth";
import { decode, encode, encoder, random } from "./primitives";

const label = encoder.encode("COMPSIG-MLDSA65-Ed25519-SHA512");
const prefix = encoder.encode("CompositeAlgorithmSignatures2025");
function join(...parts: Uint8Array[]) {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

// RFC 10073 §§2.2, 3.2. The ML-DSA context is the algorithm label, even for empty ctx.
async function representative(message: Uint8Array, context: Uint8Array) {
  if (context.length > 255) throw new Error("署名コンテキストが長すぎます");
  const hash = await crypto.subtle.digest("SHA-512", new Uint8Array(message));
  return join(prefix, label, Uint8Array.of(context.length), context, new Uint8Array(hash));
}

// Only the non-extractable root is cloned into IndexedDB. Derived seeds are transient.
export async function createRoot(raw = random()) {
  try {
    return await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
  } finally {
    raw.fill(0);
  }
}

async function expand(root: CryptoKey, purpose: "sign" | "kem") {
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-512",
        salt: encoder.encode("veylo:device:2"),
        info: encoder.encode(purpose),
      },
      root,
      512,
    ),
  );
}

async function signingKeys(root: CryptoKey, exportPublic: boolean) {
  const seed = await expand(root, "sign");
  const pkcs8 = join(PKCS8_ED25519_PREFIX, seed.subarray(32));
  try {
    const ed = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", exportPublic, ["sign"]);
    return { ed, ...ml_dsa65.keygen(seed.subarray(0, 32)) };
  } finally {
    pkcs8.fill(0);
    seed.fill(0);
  }
}

export async function compositePublicKey(root: CryptoKey) {
  const keys = await signingKeys(root, true);
  keys.secretKey.fill(0);
  const { x } = await crypto.subtle.exportKey("jwk", keys.ed);
  if (!x) throw new Error("署名公開鍵が不正です");
  return encode(join(keys.publicKey, decode(x)));
}

export async function signComposite(root: CryptoKey, message: Uint8Array) {
  const input = await representative(message, new Uint8Array());
  const keys = await signingKeys(root, false);
  try {
    const traditional = await crypto.subtle.sign("Ed25519", keys.ed, input);
    return encode(
      join(ml_dsa65.sign(input, keys.secretKey, { context: label }), new Uint8Array(traditional)),
    );
  } finally {
    keys.secretKey.fill(0);
  }
}

export async function verifyComposite(
  publicKey: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
  context: Uint8Array = new Uint8Array(),
): Promise<boolean> {
  if (publicKey.length !== 1952 + 32 || signature.length !== 3309 + 64 || context.length > 255) {
    return false;
  }
  try {
    const input = await representative(message, context);
    const ed = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(publicKey.subarray(1952)),
      "Ed25519",
      false,
      ["verify"],
    );
    return (
      (await crypto.subtle.verify(
        "Ed25519",
        ed,
        new Uint8Array(signature.subarray(3309)),
        input,
      )) &&
      ml_dsa65.verify(signature.subarray(0, 3309), input, publicKey.subarray(0, 1952), {
        context: label,
      })
    );
  } catch {
    return false;
  }
}

async function kemKeys(root: CryptoKey) {
  const seed = await expand(root, "kem");
  try {
    return ml_kem768.keygen(seed);
  } finally {
    seed.fill(0);
  }
}

export async function kemPublicKey(root: CryptoKey) {
  const keys = await kemKeys(root);
  keys.secretKey.fill(0);
  return encode(keys.publicKey);
}

export function encapsulate(recipient: string) {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(decode(recipient));
  return { publicKey: encode(cipherText), sharedSecret };
}

export async function decapsulate(root: CryptoKey, ciphertext: string) {
  const keys = await kemKeys(root);
  try {
    return ml_kem768.decapsulate(decode(ciphertext), keys.secretKey);
  } finally {
    keys.secretKey.fill(0);
  }
}
