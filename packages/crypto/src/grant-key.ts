import * as v from "valibot";
import { deviceEncryptionKeySchema, capsuleSchema, PQ_REVIEW } from "@veylo/shared";
import { decode, encode, encoder } from "./primitives";

// Keep the entire optional implementation out of the production service worker cache.
export function loadPqSuite() {
  if (import.meta.env.DEV && PQ_REVIEW) return import("./pq-suite");
  throw new Error("検証用の暗号スイートは無効です");
}

export const ECDH_ALGO = { name: "ECDH", namedCurve: "P-256" } as const;

export async function prepareGrant(recipient: string) {
  v.parse(deviceEncryptionKeySchema, recipient);
  if (PQ_REVIEW) {
    const kem = (await loadPqSuite()).encapsulate(recipient);
    return { publicKey: "VQ2_" + kem.publicKey, source: await grantSource(kem.sharedSecret) };
  }
  const ephemeral = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveBits"]);
  const spki = await crypto.subtle.exportKey("spki", ephemeral.publicKey);
  return {
    source: await ecdhSource(ephemeral.privateKey, recipient),
    publicKey: v.parse(capsuleSchema, encode(new Uint8Array(spki))),
  };
}

async function ecdhSource(privateKey: CryptoKey, peerSpkiB64: string) {
  const peerPublicKey = await crypto.subtle.importKey(
    "spki",
    decode(v.parse(deviceEncryptionKeySchema, peerSpkiB64)),
    ECDH_ALGO,
    false,
    [],
  );
  const shared = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: peerPublicKey }, privateKey, 256),
  );
  return grantSource(shared);
}

async function grantSource(shared: Uint8Array<ArrayBuffer>) {
  try {
    return await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  } finally {
    shared.fill(0);
  }
}

export async function openGrantSource(privateKey: CryptoKey, capsule: string) {
  v.parse(capsuleSchema, capsule);
  if (PQ_REVIEW) {
    const pq = await loadPqSuite();
    return grantSource(await pq.decapsulate(privateKey, capsule.slice(4)));
  }
  return ecdhSource(privateKey, capsule);
}

export async function deriveGrantAesKey(
  hkdf: CryptoKey,
  aad: string,
  salt = "veylo:device-grant:1",
): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode(salt),
      // WebCrypto limits HKDF info to 1024 bytes in some runtimes.
      info: PQ_REVIEW
        ? await crypto.subtle.digest("SHA-256", encoder.encode(aad))
        : encoder.encode(aad),
    },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}
