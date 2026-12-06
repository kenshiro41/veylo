import { type startAuthentication, type startRegistration } from "@simplewebauthn/browser";
import * as v from "valibot";
import { decode } from "@veylo/crypto";
import {
  type LocalPasskeyRecord,
  localPasskeySchema,
  localPasskeyTransportSchema,
} from "@veylo/shared";

type Registration = Awaited<ReturnType<typeof startRegistration>>;
type Assertion = Awaited<ReturnType<typeof startAuthentication>>;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

const clientDataSchema = v.object({
  type: v.string(),
  challenge: v.string(),
  origin: v.string(),
});

const supportedAlgorithmSchema = v.union([v.literal(-7), v.literal(-257), v.literal(-8)]);

function parseClientData(clientDataB64: string) {
  const bytes = decode(clientDataB64);
  const raw: unknown = JSON.parse(textDecoder.decode(bytes));
  return { parsed: v.parse(clientDataSchema, raw), bytes };
}

function assertClientData(
  parsed: v.InferOutput<typeof clientDataSchema>,
  expected: { type: "webauthn.create" | "webauthn.get"; challenge: string; origin: string },
) {
  if (
    parsed.type !== expected.type ||
    parsed.challenge !== expected.challenge ||
    parsed.origin !== expected.origin
  ) {
    throw new Error("パスキーの認証情報またはオリジンが一致しません");
  }
}

function parseAuthenticatorData(authDataB64: string) {
  const bytes = decode(authDataB64);
  if (bytes.length < 37) throw new Error("パスキーの認証データが不正です");
  const flags = bytes[32];
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) {
    throw new Error("パスキーの本人確認（User Verification）が必要です");
  }
  const signCount = new DataView(bytes.buffer, bytes.byteOffset + 33, 4).getUint32(0, false);
  return { bytes, rpIdHash: bytes.subarray(0, 32), signCount };
}

async function assertRpIdHash(rpIdHash: Uint8Array, rpId: string) {
  const expected = new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(rpId)));
  if (expected.length !== rpIdHash.length || expected.some((byte, i) => byte !== rpIdHash[i])) {
    throw new Error("パスキーの RP ID が一致しません");
  }
}

function assertDerIntBounds(der: Uint8Array, start: number, end: number) {
  const len = end - start;
  const negative = (der[start] & 0x80) !== 0;
  const redundantZero = len > 1 && der[start] === 0 && (der[start + 1] & 0x80) === 0;
  if (len < 1 || end > der.length || negative || redundantZero) {
    throw new Error("パスキーの署名形式が不正です");
  }
}

function readDerInteger(der: Uint8Array, offset: number) {
  if (offset + 2 > der.length || der[offset] !== 0x02) {
    throw new Error("パスキーの署名形式が不正です");
  }
  const start = offset + 2;
  const end = start + der[offset + 1];
  assertDerIntBounds(der, start, end);
  const trimmed = der[start] === 0 ? der.subarray(start + 1, end) : der.subarray(start, end);
  if (trimmed.length > 32) throw new Error("パスキーの署名形式が不正です");
  const out = new Uint8Array(32);
  out.set(trimmed, 32 - trimmed.length);
  return { bytes: out, next: end };
}

export function derToP1363(der: Uint8Array): Uint8Array<ArrayBuffer> {
  if (der.length < 8 || der[0] !== 0x30 || (der[1] & 0x80) !== 0 || 2 + der[1] !== der.length) {
    throw new Error("パスキーの署名形式が不正です");
  }
  const r = readDerInteger(der, 2);
  const s = readDerInteger(der, r.next);
  if (s.next !== der.length) throw new Error("パスキーの署名形式が不正です");
  const result = new Uint8Array(64);
  result.set(r.bytes, 0);
  result.set(s.bytes, 32);
  if (result.every((byte) => byte === 0)) throw new Error("パスキーの署名形式が不正です");
  return result;
}

function verifySignatureAlgorithm(algorithm: LocalPasskeyRecord["algorithm"]) {
  if (algorithm === -7) {
    return {
      importAlgo: { name: "ECDSA", namedCurve: "P-256" },
      verifyAlgo: { name: "ECDSA", hash: "SHA-256" },
    } as const;
  }
  if (algorithm === -257) {
    return {
      importAlgo: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      verifyAlgo: { name: "RSASSA-PKCS1-v1_5" },
    } as const;
  }
  return { importAlgo: { name: "Ed25519" }, verifyAlgo: { name: "Ed25519" } } as const;
}

async function verifyAssertionSignature(params: {
  publicKey: string;
  algorithm: LocalPasskeyRecord["algorithm"];
  authDataBytes: Uint8Array;
  clientDataBytes: Uint8Array;
  signatureB64: string;
}) {
  const clientDataHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(params.clientDataBytes)),
  );
  const signed = new Uint8Array(params.authDataBytes.length + clientDataHash.length);
  signed.set(params.authDataBytes, 0);
  signed.set(clientDataHash, params.authDataBytes.length);
  const { importAlgo, verifyAlgo } = verifySignatureAlgorithm(params.algorithm);
  const cryptoKey = await crypto.subtle.importKey(
    "spki",
    decode(params.publicKey),
    importAlgo,
    false,
    ["verify"],
  );
  const rawSig = decode(params.signatureB64);
  const signature = params.algorithm === -7 ? derToP1363(rawSig) : rawSig;
  const verified = await crypto.subtle.verify(verifyAlgo, cryptoKey, signature, signed);
  if (!verified) throw new Error("パスキーの署名を検証できませんでした");
}

function assertUserHandleMatch(userHandle: unknown, expectedVaultId: string) {
  if (typeof userHandle !== "string" || userHandle.length === 0) return;
  const decoded = textDecoder.decode(decode(userHandle));
  if (decoded !== expectedVaultId) throw new Error("別の保管庫またはアカウントのパスキーです");
}

function assertCounterValid(storedCounter: number, newCounter: number) {
  if (storedCounter > 0 && newCounter > 0 && newCounter <= storedCounter) {
    throw new Error("パスキーの署名カウンタが不正です");
  }
}

export function extractLocalPasskeyRecord(
  response: Registration,
  name = "",
  now = Date.now(),
): LocalPasskeyRecord | undefined {
  const attestation = Reflect.get(response, "response") as
    | Partial<Registration["response"]>
    | undefined;
  if (!attestation) return;
  const pubKey = attestation.publicKey;
  const authDataB64 = attestation.authenticatorData;
  const algResult = v.safeParse(supportedAlgorithmSchema, attestation.publicKeyAlgorithm);
  if (typeof pubKey !== "string" || typeof authDataB64 !== "string" || !algResult.success) return;
  const authData = parseAuthenticatorData(authDataB64);
  const transports = (attestation.transports ?? []).filter(
    (item): item is LocalPasskeyRecord["transports"][number] =>
      v.safeParse(localPasskeyTransportSchema, item).success,
  );
  return v.parse(localPasskeySchema, {
    id: response.id,
    publicKey: pubKey,
    algorithm: algResult.output,
    counter: authData.signCount,
    name: name.trim().slice(0, 100),
    transports,
    createdAt: now,
    lastUsedAt: null,
  });
}

export async function verifyLocalRegistrationResponse(params: {
  response: Registration;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  name?: string;
  now?: number;
}): Promise<LocalPasskeyRecord> {
  const { response, expectedChallenge, expectedOrigin, expectedRpId, name, now } = params;
  const { parsed } = parseClientData(response.response.clientDataJSON);
  assertClientData(parsed, {
    type: "webauthn.create",
    challenge: expectedChallenge,
    origin: expectedOrigin,
  });
  const authDataB64 = response.response.authenticatorData;
  if (typeof authDataB64 !== "string") {
    throw new Error("パスキーの認証データを取得できませんでした");
  }
  const authData = parseAuthenticatorData(authDataB64);
  await assertRpIdHash(authData.rpIdHash, expectedRpId);
  const record = extractLocalPasskeyRecord(response, name, now);
  if (!record) {
    throw new Error(
      "パスキーの公開鍵を取得できませんでした。別のブラウザまたは認証器をお試しください",
    );
  }
  return record;
}

export async function verifyLocalAssertionResponse(params: {
  assertion: Assertion;
  expectedChallenge: string;
  expectedOrigin: string;
  expectedRpId: string;
  expectedVaultId: string;
  record?: LocalPasskeyRecord;
  requireStoredKey?: boolean;
}): Promise<{ id: string; newCounter: number }> {
  const { assertion, expectedChallenge, expectedOrigin, expectedRpId, expectedVaultId, record } =
    params;
  const { parsed, bytes: clientDataBytes } = parseClientData(assertion.response.clientDataJSON);
  assertClientData(parsed, {
    type: "webauthn.get",
    challenge: expectedChallenge,
    origin: expectedOrigin,
  });
  const authData = parseAuthenticatorData(assertion.response.authenticatorData);
  await assertRpIdHash(authData.rpIdHash, expectedRpId);
  assertUserHandleMatch(assertion.response.userHandle, expectedVaultId);
  if (params.requireStoredKey !== false && !record) {
    throw new Error("この端末に保存されているパスキー情報と一致しません");
  }
  if (record) {
    if (assertion.id !== record.id) {
      throw new Error("この端末に保存されているパスキー情報と一致しません");
    }
    assertCounterValid(record.counter, authData.signCount);
    await verifyAssertionSignature({
      publicKey: record.publicKey,
      algorithm: record.algorithm,
      authDataBytes: authData.bytes,
      clientDataBytes,
      signatureB64: assertion.response.signature,
    });
  }
  return { id: assertion.id, newCounter: authData.signCount };
}
