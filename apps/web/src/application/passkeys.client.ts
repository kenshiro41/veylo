import {
  type DeviceKeyGrant,
  type KeyBundle,
  type KeyVersion,
  type PasskeyResponse,
} from "@veylo/shared";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { derivePasskeyKey, type DeviceKeyPair, encode } from "@veylo/crypto";
import { ApiError, api } from "@veylo/api-client";
import {
  buildDeviceProof,
  commitDeviceIdentity,
  loadDeviceIdentity,
  prepareDeviceIdentity,
} from "./device-identity.client";

type Assertion = Awaited<ReturnType<typeof startAuthentication>>;
type Registration = Awaited<ReturnType<typeof startRegistration>>;
export type PasskeyKey = { id: string; key: CryptoKey };
export const missingPRF =
  "このパスキーでは解除用の応答を取得できません。別のパスキーか復旧キーを使ってください";
const prf = { eval: { first: new TextEncoder().encode("veylo:vault-unlock:1") } };

function serverResponse(credential: Assertion | Registration): PasskeyResponse {
  const { id, rawId, type, response } = credential;
  return { id, rawId, type, response, clientExtensionResults: {} };
}

async function readPasskeyKey(assertion: Assertion): Promise<PasskeyKey | undefined> {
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

async function attemptPasskeyLogin(expectedUserId?: string) {
  const local = await loadDeviceIdentity();
  const options = await api.v1.auth.login.options({
    expectedUserId,
    knownDeviceId: local?.deviceId ?? null,
  });
  const pair = await prepareDeviceIdentity(options.deviceId);
  const assertion = await startAuthentication({ optionsJSON: { ...options, extensions: { prf } } });
  const key = await readPasskeyKey(assertion);
  const deviceProof = await buildDeviceProof(pair, "login", options.challenge);
  const session = await api.v1.auth.login.verify({
    response: serverResponse(assertion),
    deviceProof,
  });
  await commitDeviceIdentity(pair);
  return { session, key, devicePair: pair };
}

export async function loginWithPasskey(expectedUserId?: string) {
  try {
    return await attemptPasskeyLogin(expectedUserId);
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
      return attemptPasskeyLogin(expectedUserId);
    throw error;
  }
}

export async function registerPasskey(
  bundle: KeyBundle | undefined,
  prepare?: (
    key: PasskeyKey | undefined,
    devicePair: DeviceKeyPair,
  ) => Promise<{
    bundle: KeyBundle;
    recoveryPublicKey?: string;
    deviceGrant?: DeviceKeyGrant;
  }>,
  passkeyName?: string,
) {
  if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
  const options = await api.v1.auth.register.options({ bundleId: bundle.id });
  const response = await startRegistration({
    optionsJSON: { ...options, extensions: { prf: {} } },
  });
  const pair = await prepareDeviceIdentity(options.deviceId);
  const credential = prepare
    ? await optionalRegistrationPrf(response, options.rp.id)
    : undefined;
  const prepared = prepare ? await prepare(credential, pair) : { bundle };
  const deviceProof = await buildDeviceProof(pair, "register", options.challenge);
  const session = await api.v1.auth.register.verify({
    response: serverResponse(response),
    bundle: prepared.bundle,
    deviceProof,
    ...(prepared.recoveryPublicKey ? { recoveryPublicKey: prepared.recoveryPublicKey } : {}),
    ...(passkeyName ? { passkeyName } : {}),
    ...(prepared.deviceGrant ? { deviceGrant: prepared.deviceGrant } : {}),
  });
  await commitDeviceIdentity(pair);
  return { session, bundle: prepared.bundle, devicePair: pair };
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

export function reauthenticate() {
  return withSessionChange(() => assertPasskey(false));
}

export async function assertPasskey(withPRF: boolean) {
  const options = await api.v1.auth.reauth.options();
  const pair = await prepareDeviceIdentity(options.deviceId);
  const assertion = await startAuthentication({
    optionsJSON: withPRF ? { ...options, extensions: { prf } } : options,
  });
  const key = withPRF ? await readPasskeyKey(assertion) : undefined;
  const deviceProof = await buildDeviceProof(pair, "reauth", options.challenge);
  await api.v1.auth.reauth.verify({ response: serverResponse(assertion), deviceProof });
  await commitDeviceIdentity(pair);
  return key;
}

export async function registerSpare(options?: {
  passkeyName?: string;
  prepareUnlock?: (
    key: PasskeyKey,
  ) => Promise<{ bundle: KeyBundle; baseVersion: number }>;
}): Promise<KeyVersion | void> {
  const regOptions = await api.v1.auth.passkeys.options();
  const response = await startRegistration({
    optionsJSON: { ...regOptions, extensions: { prf: {} } },
  });
  if (options?.prepareUnlock) {
    const prfKey = await optionalRegistrationPrf(response, regOptions.rp.id);
    if (prfKey) {
      const prepared = await options.prepareUnlock(prfKey);
      return api.v1.auth.passkeys.verifyUnlock({
        response: serverResponse(response),
        ...prepared,
        ...(options.passkeyName ? { passkeyName: options.passkeyName } : {}),
      });
    }
  }
  await api.v1.auth.passkeys.verify(
    options?.passkeyName
      ? { response: serverResponse(response), passkeyName: options.passkeyName }
      : serverResponse(response),
  );
}
