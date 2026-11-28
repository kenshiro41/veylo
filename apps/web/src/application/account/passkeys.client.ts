import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import * as v from "valibot";
import {
  buildDeviceProof,
  commitDeviceIdentity,
  loadDeviceIdentity,
  prepareDeviceIdentity,
} from "@/application/devices/device-identity.client";
import { ApiError, api, TurnstileWaitError } from "@veylo/api-client";
import { derivePasskeyKey, type DeviceKeyPair, encode, generateDeviceKeyPair } from "@veylo/crypto";
import {
  type DeviceKeyGrant,
  type KeyBundle,
  type KeyVersion,
  type PasskeyResponse,
  idSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Assertion = Awaited<ReturnType<typeof startAuthentication>>;
type Registration = Awaited<ReturnType<typeof startRegistration>>;
export type PasskeyKey = { id: string; key: CryptoKey };
export const missingPRF =
  "このパスキーでは解除用の応答を取得できません。別のパスキーか復旧キーを使ってください";
export const prf = { eval: { first: new TextEncoder().encode("veylo:vault-unlock:1") } };

function serverResponse(credential: Assertion | Registration): PasskeyResponse {
  const { id, rawId, type, response } = credential;
  return { id, rawId, type, response, clientExtensionResults: {} };
}

export async function readPasskeyKey(assertion: Assertion): Promise<PasskeyKey | undefined> {
  const result = assertion.clientExtensionResults.prf?.results?.first;
  if (!(result instanceof ArrayBuffer)) return;
  const bytes = new Uint8Array(result);
  try {
    if (bytes.length !== 32) return;
    return { id: assertion.id, key: await derivePasskeyKey(bytes, assertion.id) };
  } finally {
    bytes.fill(0);
  }
}

function decodeUserHandle(userHandle: unknown): string | undefined {
  if (typeof userHandle !== "string" || !userHandle) return;
  try {
    const padded = userHandle.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
    const decoded = new TextDecoder().decode(bytes);
    return v.safeParse(idSchema, decoded).success ? decoded : undefined;
  } catch {
    return;
  }
}

async function resolveLoginPair(params: {
  expectedUserId?: string;
  store?: LocalStore | null;
  peekLocalDevice?: (userId: string) => Promise<DeviceKeyPair | undefined>;
  ignoreLocalDevice: boolean;
  defaultDeviceId: string;
  userHandle?: unknown;
}): Promise<DeviceKeyPair> {
  if (!params.ignoreLocalDevice) {
    if (params.store) {
      return prepareDeviceIdentity(params.store, params.defaultDeviceId);
    }
    const resolvedUserId = decodeUserHandle(params.userHandle);
    if (resolvedUserId && params.peekLocalDevice) {
      const existing = await params.peekLocalDevice(resolvedUserId);
      if (existing) return existing;
    }
  }
  return generateDeviceKeyPair(params.defaultDeviceId);
}

async function attemptPasskeyLogin(params: {
  expectedUserId?: string;
  store?: LocalStore | null;
  peekLocalDevice?: (userId: string) => Promise<DeviceKeyPair | undefined>;
  ignoreLocalDevice?: boolean;
}) {
  const local =
    !params.ignoreLocalDevice && params.store ? await loadDeviceIdentity(params.store) : undefined;
  const options = await api.v1.auth.login.options({
    expectedUserId: params.expectedUserId,
    knownDeviceId: local?.deviceId ?? null,
  });
  const assertion = await startAuthentication({ optionsJSON: { ...options, extensions: { prf } } });
  const userHandle = (assertion as { response?: { userHandle?: unknown } }).response?.userHandle;
  const pair = await resolveLoginPair({
    expectedUserId: params.expectedUserId,
    store: params.store,
    peekLocalDevice: params.peekLocalDevice,
    ignoreLocalDevice: Boolean(params.ignoreLocalDevice),
    defaultDeviceId: options.deviceId,
    userHandle,
  });
  const key = await readPasskeyKey(assertion);
  const deviceProof = await buildDeviceProof(pair, "login", options.challenge);
  const session = await api.v1.auth.login.verify({
    response: serverResponse(assertion),
    deviceProof,
  });
  return { session, key, devicePair: pair };
}

export async function loginWithPasskey(options?: {
  expectedUserId?: string;
  store?: LocalStore | null;
  peekLocalDevice?: (userId: string) => Promise<DeviceKeyPair | undefined>;
}) {
  try {
    return await attemptPasskeyLogin(options ?? {});
  } catch (error) {
    const code =
      error instanceof ApiError &&
      error.status === 409 &&
      typeof error.data === "object" &&
      error.data !== null &&
      "error" in error.data
        ? (error.data as { error?: unknown }).error
        : undefined;
    if (code === "DEVICE_SWITCH_RETRY" || code === "AUTH_RETRY")
      return attemptPasskeyLogin({ ...options, ignoreLocalDevice: true });
    throw error;
  }
}

export class RegistrationIncompleteError extends Error {
  constructor(public outcome: "unregistered" | "unknown" = "unknown") {
    super(
      outcome === "unregistered"
        ? "パスキーはサーバーに登録されませんでした"
        : "パスキーの登録結果を確認できませんでした",
    );
  }
}

type PreparedRegistration = Parameters<typeof api.v1.auth.register.verify>[0];

function registrationRejected(error: unknown) {
  if (error instanceof TurnstileWaitError) return true;
  if (!(error instanceof ApiError) || !error.data || typeof error.data !== "object") return false;
  const code = "error" in error.data ? error.data.error : undefined;
  return error.status === 400 && (code === "CHALLENGE_MISSING" || code === "CHALLENGE_EXPIRED");
}

async function verifyRegistration(
  body: PreparedRegistration,
  signal?: AbortSignal,
  retryUntil?: number,
) {
  try {
    return await api.v1.auth.register.verify(body, { signal, retryUntil });
  } catch (error) {
    if (!signal) throw error;
    if (registrationRejected(error)) throw new RegistrationIncompleteError("unregistered");
    if (signal.aborted) throw error;
    // A lost response is not evidence that the server transaction failed.
    const session = await api.v1.me(signal).catch(() => null);
    if (
      session?.userId === body.bundle.id &&
      session.deviceId === body.deviceProof.deviceId &&
      session.approved
    )
      return session;
    throw error;
  }
}

export async function registerPasskey(
  bundle: KeyBundle | undefined,
  prepare: (
    key: PasskeyKey | undefined,
    devicePair: DeviceKeyPair,
  ) => Promise<{
    bundle: KeyBundle;
    recoveryPublicKey: string;
    deviceGrant: DeviceKeyGrant;
  }>,
  passkeyName?: string,
  options?: { store?: LocalStore; signal?: AbortSignal },
) {
  if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
  const { store, signal } = options ?? {};
  const registrationOptions = await api.v1.auth.register.options({ bundleId: bundle.id }, signal);
  // The server's challenge cookie is valid for five minutes. The server remains authoritative.
  const retryUntil = signal ? Date.now() + 300000 : undefined;
  signal?.throwIfAborted();
  const response = await startRegistration({
    optionsJSON: { ...registrationOptions, extensions: { prf: {} } },
  });
  let submitted = false;
  try {
    signal?.throwIfAborted();
    const pair = await prepareDeviceIdentity(store, registrationOptions.deviceId);
    const credential = await optionalRegistrationPrf(response, registrationOptions.rp.id);
    const prepared = await prepare(credential, pair);
    const deviceProof = await buildDeviceProof(pair, "register", registrationOptions.challenge);
    signal?.throwIfAborted();
    submitted = true;
    const session = await verifyRegistration(
      {
        response: serverResponse(response),
        bundle: prepared.bundle,
        deviceProof,
        recoveryPublicKey: prepared.recoveryPublicKey,
        ...(passkeyName ? { passkeyName } : {}),
        deviceGrant: prepared.deviceGrant,
      },
      signal,
      retryUntil,
    );
    if (store) await commitDeviceIdentity(store, pair);
    return { session, bundle: prepared.bundle, devicePair: pair, registration: response };
  } catch (error) {
    if (signal && !(error instanceof RegistrationIncompleteError))
      throw new RegistrationIncompleteError(submitted ? "unknown" : "unregistered");
    throw error;
  }
}

async function optionalRegistrationPrf(
  response: Registration,
  rpId?: string,
): Promise<PasskeyKey | undefined> {
  const prfExt = response.clientExtensionResults.prf;
  if (prfExt && prfExt.enabled === false) return;
  try {
    const assertion = await startAuthentication({
      optionsJSON: {
        rpId,
        challenge: encode(crypto.getRandomValues(new Uint8Array(32))),
        userVerification: "required",
        allowCredentials: [{ id: response.id, type: "public-key" }],
        extensions: { prf },
      },
    });
    const key = await readPasskeyKey(assertion);
    if (key && key.id !== response.id) throw new Error(missingPRF);
    return key;
  } catch (error) {
    if (error instanceof Error && error.message === missingPRF) throw error;
    return;
  }
}

export function withSessionChange<T>(action: () => Promise<T>) {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  return browser.locks ? browser.locks.request("veylo-session", action) : action();
}

export function reauthenticate(store?: LocalStore | null) {
  return withSessionChange(() => assertPasskey(false, store));
}

export async function assertPasskey(withPRF: boolean, store?: LocalStore | null) {
  const options = await api.v1.auth.reauth.options();
  const pair = await prepareDeviceIdentity(store, options.deviceId);
  const assertion = await startAuthentication({
    optionsJSON: withPRF ? { ...options, extensions: { prf } } : options,
  });
  const key = withPRF ? await readPasskeyKey(assertion) : undefined;
  const deviceProof = await buildDeviceProof(pair, "reauth", options.challenge);
  await api.v1.auth.reauth.verify({ response: serverResponse(assertion), deviceProof });
  if (store) await commitDeviceIdentity(store, pair);
  return key;
}

export async function registerSpare(options?: {
  passkeyName?: string;
  prepareUnlock?: (key: PasskeyKey) => Promise<{ bundle: KeyBundle; baseVersion: number }>;
}): Promise<(KeyVersion & { registration: Registration }) | void> {
  const regOptions = await api.v1.auth.passkeys.options();
  const response = await startRegistration({
    optionsJSON: { ...regOptions, extensions: { prf: {} } },
  });
  if (options?.prepareUnlock) {
    const prfKey = await optionalRegistrationPrf(response, regOptions.rp.id);
    if (prfKey) {
      const prepared = await options.prepareUnlock(prfKey);
      const version = await api.v1.auth.passkeys.verifyUnlock({
        response: serverResponse(response),
        ...prepared,
        ...(options.passkeyName ? { passkeyName: options.passkeyName } : {}),
      });
      return { ...version, registration: response };
    }
  }
  await api.v1.auth.passkeys.verify(
    options?.passkeyName
      ? { response: serverResponse(response), passkeyName: options.passkeyName }
      : serverResponse(response),
  );
}
