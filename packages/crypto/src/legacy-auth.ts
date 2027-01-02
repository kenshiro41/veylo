import * as v from "valibot";
import {
  legacySignature,
  legacySpki,
  PQ_REVIEW,
  requireValue,
  signatureSchema,
} from "@veylo/shared";
import { loadPqSuite } from "./grant-key";
import { decode, encode, encoder } from "./primitives";

export const ECDSA_ALGO = { name: "ECDSA", namedCurve: "P-256" } as const;
export const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

export async function deriveRecoverySeed(
  recoveryKey: string,
  userId: string,
  version: 1 | 2,
): Promise<Uint8Array<ArrayBuffer>> {
  const normalized = recoveryKey.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(normalized)) throw new Error("復旧キーの形式を確認してください");
  const raw = decode(normalized);
  try {
    const hkdf = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: encoder.encode(`veylo:recovery-auth:${version}`),
        info: encoder.encode(userId),
      },
      hkdf,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    raw.fill(0);
  }
}

export async function deriveLegacyRecoveryAuthKeyPair(recoveryKey: string, userId: string) {
  const seed = await deriveRecoverySeed(recoveryKey, userId, 1);
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.length + seed.length);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.length);
  try {
    const temp = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
    const jwk = await crypto.subtle.exportKey("jwk", temp);
    const publicKey = v.parse(v.string(), jwk.x);
    const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, [
      "sign",
    ]);
    return { privateKey, publicKey };
  } finally {
    seed.fill(0);
    pkcs8.fill(0);
  }
}

export async function signLegacyRecoveryChallenge(
  recoveryKey: string,
  userId: string,
  transcript: string,
): Promise<string> {
  const { privateKey } = await deriveLegacyRecoveryAuthKeyPair(recoveryKey, userId);
  return encode(
    new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, encoder.encode(transcript))),
  );
}

export async function verifyLegacyRecoverySignature(
  recoveryPublicKey: string,
  signature: string,
  transcript: string,
): Promise<boolean> {
  try {
    return await verifyClassical(
      recoveryPublicKey,
      v.parse(legacySignature, signature),
      transcript,
      true,
    );
  } catch {
    return false;
  }
}

const MAX_VERIFICATION_KEYS = 64;
const verificationKeys = new Map<string, CryptoKey>();

async function verificationKey(publicKey: string, recovery: boolean) {
  const id = recovery ? `Ed25519:${publicKey}` : `P-256:${publicKey}`;
  const cached = verificationKeys.get(id);
  const key =
    cached ??
    (await crypto.subtle.importKey(
      recovery ? "raw" : "spki",
      decode(publicKey),
      recovery ? "Ed25519" : ECDSA_ALGO,
      false,
      ["verify"],
    ));
  verificationKeys.delete(id);
  verificationKeys.set(id, key);
  if (verificationKeys.size > MAX_VERIFICATION_KEYS) {
    verificationKeys.delete(requireValue(verificationKeys.keys().next().value));
  }
  return key;
}

export async function verifyClassical(
  publicKey: string,
  signature: string,
  transcript: string,
  recovery: boolean,
) {
  const sig = decode(signature);
  if (sig.length !== 64) return false;
  const key = await verificationKey(publicKey, recovery);
  return crypto.subtle.verify(
    recovery ? "Ed25519" : ECDSA_SIGN,
    key,
    sig,
    encoder.encode(transcript),
  );
}

export async function signLegacyMigration(input: {
  devicePrivateKey: CryptoKey;
  recoveryKey: string;
  userId: string;
  transcript: string;
  recoverySuite?: 1 | 2;
}) {
  if (!PQ_REVIEW) throw new Error("鍵の移行は有効ではありません");
  const data = encoder.encode(input.transcript);
  let previousSignature: string;
  if (input.recoverySuite === 2) {
    const seed = await deriveRecoverySeed(input.recoveryKey, input.userId, 2);
    try {
      previousSignature = await (
        await loadPqSuite()
      ).signComposite(await (await loadPqSuite()).createRoot(seed), data);
    } finally {
      seed.fill(0);
    }
  } else {
    const { privateKey } = await deriveLegacyRecoveryAuthKeyPair(input.recoveryKey, input.userId);
    previousSignature = encode(
      new Uint8Array(await crypto.subtle.sign("Ed25519", privateKey, data)),
    );
  }
  const deviceSignature =
    input.devicePrivateKey.algorithm.name === "ECDSA"
      ? encode(new Uint8Array(await crypto.subtle.sign(ECDSA_SIGN, input.devicePrivateKey, data)))
      : await (await loadPqSuite()).signComposite(input.devicePrivateKey, data);
  return {
    previousSignature:
      input.recoverySuite === 2
        ? v.parse(signatureSchema, previousSignature)
        : v.parse(legacySignature, previousSignature),
    legacyDeviceSignature:
      input.devicePrivateKey.algorithm.name === "ECDSA"
        ? v.parse(legacySignature, deviceSignature)
        : v.parse(signatureSchema, deviceSignature),
  };
}

export async function verifyLegacyMigrationSignatures(input: {
  devicePublicKey: string;
  recoveryPublicKey: string;
  deviceSignature: string;
  recoverySignature: string;
  transcript: string;
}): Promise<boolean> {
  if (!PQ_REVIEW) return false;
  try {
    const deviceIsComposite = !v.is(legacySpki, input.devicePublicKey);
    const devicePublicBytes = decode(input.devicePublicKey);
    const deviceValid = deviceIsComposite
      ? await (
          await loadPqSuite()
        ).verifyComposite(
          devicePublicBytes,
          decode(input.deviceSignature),
          encoder.encode(input.transcript),
        )
      : await verifyClassical(
          input.devicePublicKey,
          v.parse(legacySignature, input.deviceSignature),
          input.transcript,
          false,
        );
    const recoveryIsLegacy = /^[A-Za-z0-9_-]{43}$/.test(input.recoveryPublicKey);
    const recoveryValid = recoveryIsLegacy
      ? await verifyClassical(
          input.recoveryPublicKey,
          v.parse(legacySignature, input.recoverySignature),
          input.transcript,
          true,
        )
      : await (
          await loadPqSuite()
        ).verifyComposite(
          decode(input.recoveryPublicKey),
          decode(input.recoverySignature),
          encoder.encode(input.transcript),
        );
    return deviceValid && recoveryValid;
  } catch {
    return false;
  }
}
