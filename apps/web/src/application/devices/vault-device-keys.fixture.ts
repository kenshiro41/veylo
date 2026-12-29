import { derivePasskeyKey } from "@veylo/crypto";

export const nativeFetch = globalThis.fetch.bind(globalThis);

export const regOptions = (deviceId: string) => ({
  challenge: "ch-1",
  expiresInMs: 300000,
  rp: { name: "Veylo" },
  user: { id: "u", name: "u", displayName: "u" },
  pubKeyCredParams: [{ type: "public-key" as const, alg: -7 }],
  deviceId,
});

export async function prfPasskey(id: string) {
  const first = crypto.getRandomValues(new Uint8Array(32));
  const key = await derivePasskeyKey(first, id);
  return {
    key,
    assertion: { id, clientExtensionResults: { prf: { results: { first: first.buffer } } } },
  };
}

export function deviceRow(
  id: string,
  name: string,
  status: "approved" | "revoked",
  keys: { signPublicKey: string; encryptPublicKey: string; fingerprint: string },
) {
  return {
    id,
    name,
    status,
    createdAt: 1,
    lastSeenAt: 1,
    signPublicKey: keys.signPublicKey,
    encryptPublicKey: keys.encryptPublicKey,
    keyFingerprint: keys.fingerprint,
  };
}
