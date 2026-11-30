import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import * as v from "valibot";
import {
  extractLocalPasskeyRecord,
  verifyLocalAssertionResponse,
  verifyLocalRegistrationResponse,
} from "@/application/account/local-passkeys-verify.client";
import { type PasskeyKey, prf, readPasskeyKey } from "@/application/account/passkeys.client";
import { type VaultRuntime } from "@/application/vault-state.client";
import { encode } from "@veylo/crypto";
import { type LocalPasskeyRecord, accountLabelSchema, localPasskeySchema } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export {
  extractLocalPasskeyRecord,
  verifyLocalAssertionResponse,
  verifyLocalRegistrationResponse,
} from "@/application/account/local-passkeys-verify.client";

type Registration = Awaited<ReturnType<typeof startRegistration>>;
type Assertion = Awaited<ReturnType<typeof startAuthentication>>;

type LocalChallengePurpose =
  | "local-register"
  | "local-unlock"
  | "local-add-passkey"
  | "local-rotate"
  | "local-migrate"
  | "offline-unlock";

interface ChallengeEntry {
  challenge: string;
  purpose: LocalChallengePurpose;
  vaultId: string;
  expiresAt: number;
}

const CHALLENGE_TTL_MS = 5 * 60_000;
const MAX_ACTIVE_CHALLENGES = 32;
const LOCAL_PASSKEYS_KEY = "localPasskeys";
const ACCOUNT_LABEL_KEY = "accountLabel";
const textEncoder = new TextEncoder();
const activeChallenges = new Map<string, ChallengeEntry>();

export const MISSING_LOCAL_PRF_MESSAGE =
  "このパスキーはオフライン解除に必要な PRF 拡張に対応していません。別のパスキーをお試しいただくか、復旧キーをご利用ください";

export function clearLocalChallenges() {
  activeChallenges.clear();
}

export function issueLocalChallenge(
  purpose: LocalChallengePurpose,
  vaultId: string,
  now = Date.now(),
) {
  for (const [id, entry] of activeChallenges) {
    if (entry.expiresAt <= now) activeChallenges.delete(id);
  }
  if (activeChallenges.size >= MAX_ACTIVE_CHALLENGES) {
    const oldest = activeChallenges.keys().next().value;
    if (oldest) activeChallenges.delete(oldest);
  }
  const id = crypto.randomUUID();
  const challenge = encode(crypto.getRandomValues(new Uint8Array(32)));
  activeChallenges.set(id, {
    challenge,
    purpose,
    vaultId,
    expiresAt: now + CHALLENGE_TTL_MS,
  });
  return { id, challenge };
}

export function consumeLocalChallenge(
  id: string,
  expectedPurpose: LocalChallengePurpose,
  expectedVaultId: string,
  now = Date.now(),
) {
  const entry = activeChallenges.get(id);
  activeChallenges.delete(id);
  if (
    !entry ||
    entry.expiresAt <= now ||
    entry.purpose !== expectedPurpose ||
    entry.vaultId !== expectedVaultId
  ) {
    throw new Error("パスキー認証の有効期限が切れたか、状態が一致しません。もう一度お試しください");
  }
  return entry.challenge;
}

export function sanitizeAccountLabel(label?: string) {
  if (!label) return "";
  return v.parse(accountLabelSchema, label);
}

export async function assertLocalPasskey(params: {
  vaultId: string;
  allowRecords: LocalPasskeyRecord[];
  allowCredentialIds?: string[];
  purpose: Exclude<LocalChallengePurpose, "local-register">;
  requireStoredKey?: boolean;
}): Promise<{ key: PasskeyKey; counter: number; id: string }> {
  const rpId = window.location.hostname;
  const { id: challengeId, challenge } = issueLocalChallenge(params.purpose, params.vaultId);
  const allowCredentials =
    params.allowRecords.length > 0
      ? params.allowRecords.map((record) => ({
          id: record.id,
          type: "public-key" as const,
          transports: record.transports,
        }))
      : (params.allowCredentialIds ?? []).map((id) => ({ id, type: "public-key" as const }));
  if (allowCredentials.length === 0) throw new Error(MISSING_LOCAL_PRF_MESSAGE);
  let assertion: Assertion;
  try {
    assertion = await startAuthentication({
      optionsJSON: {
        rpId,
        challenge,
        userVerification: "required",
        allowCredentials,
        extensions: { prf },
      },
    });
  } catch (error) {
    activeChallenges.delete(challengeId);
    throw error;
  }
  const expectedChallenge = consumeLocalChallenge(challengeId, params.purpose, params.vaultId);
  if (params.allowCredentialIds && !params.allowCredentialIds.includes(assertion.id)) {
    throw new Error("この端末に保存されているパスキー情報と一致しません");
  }
  const matched = params.allowRecords.find((record) => record.id === assertion.id);
  const verified = await verifyLocalAssertionResponse({
    assertion,
    expectedChallenge,
    expectedOrigin: window.location.origin,
    expectedRpId: rpId,
    expectedVaultId: params.vaultId,
    record: matched,
    requireStoredKey: params.requireStoredKey,
  });
  const key = await readPasskeyKey(assertion);
  if (!key || key.id !== verified.id) throw new Error(MISSING_LOCAL_PRF_MESSAGE);
  return { key, counter: verified.newCounter, id: verified.id };
}

export async function registerLocalPasskey(params: {
  vaultId: string;
  passkeyName?: string;
  accountLabel?: string;
  excludeCredentialIds?: string[];
  purpose?: "local-register" | "local-add-passkey" | "local-migrate";
}): Promise<{ record: LocalPasskeyRecord; key: PasskeyKey }> {
  const rpId = window.location.hostname;
  const purpose = params.purpose ?? "local-register";
  const { id: challengeId, challenge } = issueLocalChallenge(purpose, params.vaultId);
  const displayName = sanitizeAccountLabel(params.accountLabel) || "Veylo";
  let response: Registration;
  try {
    response = await startRegistration({
      optionsJSON: {
        rp: { name: "Veylo", id: rpId },
        user: {
          id: encode(textEncoder.encode(params.vaultId)),
          name: displayName,
          displayName,
        },
        challenge,
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
          { type: "public-key", alg: -8 },
        ],
        timeout: 60_000,
        attestation: "none",
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        excludeCredentials: (params.excludeCredentialIds ?? []).map((id) => ({
          id,
          type: "public-key" as const,
        })),
        extensions: { prf: {} },
      },
    });
  } catch (error) {
    activeChallenges.delete(challengeId);
    throw error;
  }
  const expectedChallenge = consumeLocalChallenge(challengeId, purpose, params.vaultId);
  const record = await verifyLocalRegistrationResponse({
    response,
    expectedChallenge,
    expectedOrigin: window.location.origin,
    expectedRpId: rpId,
    name: params.passkeyName,
  });
  if (response.clientExtensionResults.prf?.enabled === false) {
    throw new Error(MISSING_LOCAL_PRF_MESSAGE);
  }
  const verified = await assertLocalPasskey({
    vaultId: params.vaultId,
    allowRecords: [record],
    purpose: "local-unlock",
  });
  return {
    record: { ...record, counter: verified.counter, lastUsedAt: Date.now() },
    key: verified.key,
  };
}

export async function loadLocalPasskeys(store: LocalStore): Promise<LocalPasskeyRecord[]> {
  const entry = await store.meta.get(LOCAL_PASSKEYS_KEY);
  if (!entry) return [];
  return v.parse(v.array(localPasskeySchema), entry.value);
}

export async function saveLocalPasskeys(store: LocalStore, records: LocalPasskeyRecord[]) {
  await store.meta.put({
    key: LOCAL_PASSKEYS_KEY,
    value: v.parse(v.array(localPasskeySchema), records),
  });
}

export async function loadAccountLabel(store: LocalStore): Promise<string | undefined> {
  const entry = await store.meta.get(ACCOUNT_LABEL_KEY);
  if (!entry) return;
  return v.parse(accountLabelSchema, entry.value);
}

export async function saveAccountLabel(store: LocalStore, label: string) {
  const sanitized = sanitizeAccountLabel(label);
  if (!sanitized) {
    await store.meta.delete(ACCOUNT_LABEL_KEY);
    return;
  }
  await store.meta.put({ key: ACCOUNT_LABEL_KEY, value: sanitized });
}

export async function upsertLocalPasskey(store: LocalStore, record: LocalPasskeyRecord) {
  const existing = await loadLocalPasskeys(store);
  await saveLocalPasskeys(store, [...existing.filter((entry) => entry.id !== record.id), record]);
}

export async function rememberActiveLocalPasskey(params: {
  runtime: VaultRuntime;
  store: LocalStore;
  accountEpoch: number;
  registration: Parameters<typeof extractLocalPasskeyRecord>[0];
  passkeyName?: string;
}) {
  const { runtime, store, accountEpoch, registration, passkeyName } = params;
  const localRecord = extractLocalPasskeyRecord(registration, passkeyName);
  if (!localRecord || accountEpoch !== runtime.accountGeneration || runtime.store !== store) return;
  await upsertLocalPasskey(store, localRecord);
}

export async function removeLocalPasskey(store: LocalStore, id: string) {
  const existing = await loadLocalPasskeys(store);
  if (existing.some((entry) => entry.id === id)) {
    await saveLocalPasskeys(
      store,
      existing.filter((entry) => entry.id !== id),
    );
  }
}
