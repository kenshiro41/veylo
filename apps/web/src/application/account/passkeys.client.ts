import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import * as v from "valibot";
import {
  buildDeviceProof,
  commitDeviceIdentity,
  loadDeviceIdentity,
  prepareDeviceIdentity,
} from "@/application/devices/device-identity.client";
import { ApiError, api, isTurnstileFailure } from "@veylo/api-client";
import { derivePasskeyKey, type DeviceKeyPair, encode, generateDeviceKeyPair } from "@veylo/crypto";
import {
  accountDisplayNameSchema,
  type DeviceKeyGrant,
  type Envelope,
  type KeyBundle,
  type KeyVersion,
  type PasskeyResponse,
  type Session,
  idSchema,
} from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

type Assertion = Awaited<ReturnType<typeof startAuthentication>>;
type Registration = Awaited<ReturnType<typeof startRegistration>>;
export type PasskeyKey = { id: string; key: CryptoKey };
export type PasskeySignalResult = "updated" | "unsupported" | "failed";

type SignalCurrentUserDetailsFn = (options: {
  rpId: string;
  userId: string;
  name: string;
  displayName: string;
}) => Promise<void>;

export async function signalPasskeyUserDetails(params: {
  rpId?: string;
  userId: string;
  displayName: string;
}): Promise<PasskeySignalResult> {
  if (typeof PublicKeyCredential === "undefined") return "unsupported";
  const signal = (
    PublicKeyCredential as typeof PublicKeyCredential & {
      signalCurrentUserDetails?: SignalCurrentUserDetailsFn;
    }
  ).signalCurrentUserDetails;
  if (typeof signal !== "function") return "unsupported";
  const rpId =
    params.rpId ?? (typeof window !== "undefined" ? window.location.hostname : undefined);
  if (!rpId) return "unsupported";
  const parsedUserId = v.safeParse(idSchema, params.userId);
  const parsedName = v.safeParse(accountDisplayNameSchema, params.displayName);
  if (!parsedUserId.success || !parsedName.success) return "failed";
  try {
    await signal.call(PublicKeyCredential, {
      rpId,
      userId: encode(new TextEncoder().encode(parsedUserId.output)),
      name: parsedName.output,
      displayName: parsedName.output,
    });
    return "updated";
  } catch {
    return "failed";
  }
}
const missingPRF =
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
  constructor(public outcome: "unregistered" | "unknown" | "registered" = "unknown") {
    super(
      outcome === "unregistered"
        ? "パスキーはサーバーに登録されませんでした"
        : "パスキーの登録処理が完了しませんでした",
    );
  }
}

type PreparedRegistration = Parameters<typeof api.v1.auth.register.verify>[0];
export type RegistrationStage = "ceremony" | "credential";
export type RegistrationControl = {
  signal?: AbortSignal;
  onStage?: (stage: RegistrationStage) => void;
};
type RegistrationPolicy =
  | ({ kind: "new-vault"; accountDisplayName?: string } & RegistrationControl)
  | { kind: "existing-vault"; store: LocalStore; accountDisplayName?: string };
type PrepareRegistration = (
  key: PasskeyKey | undefined,
  devicePair: DeviceKeyPair,
) => Promise<{
  bundle: KeyBundle;
  recoveryPublicKey: string;
  deviceGrant: DeviceKeyGrant;
  encryptedDisplayName?: Envelope;
}>;

function registrationRejected(error: unknown) {
  if (isTurnstileFailure(error)) return true;
  if (!(error instanceof ApiError) || !error.data || typeof error.data !== "object") return false;
  const code = "error" in error.data ? error.data.error : undefined;
  return error.status === 400 && (code === "CHALLENGE_MISSING" || code === "CHALLENGE_EXPIRED");
}

function matchesRegistration(
  session: Session | null,
  body: PreparedRegistration,
): session is Session {
  return (
    session !== null &&
    session.userId === body.bundle.id &&
    session.deviceId === body.deviceProof.deviceId &&
    session.approved
  );
}

async function verifyNewRegistration(
  body: PreparedRegistration,
  retryDeadline: number,
  signal?: AbortSignal,
) {
  if (signal?.aborted || retryDeadline <= performance.now())
    throw new RegistrationIncompleteError("unregistered");
  try {
    const session = await api.v1.auth.register.verify(body, { signal, retryDeadline });
    if (matchesRegistration(session, body)) return session;
  } catch (error) {
    if (registrationRejected(error)) throw new RegistrationIncompleteError("unregistered");
  }
  // A failed or mismatched response is not evidence that the server transaction failed.
  const session = await api.v1.me().catch(() => null);
  if (matchesRegistration(session, body)) return session;
  throw new RegistrationIncompleteError();
}

type RegistrationContext = {
  response: Registration;
  options: Awaited<ReturnType<typeof api.v1.auth.register.options>>;
  retryDeadline: number;
  prepare: PrepareRegistration;
  passkeyName?: string;
};

async function completeRegistration(context: RegistrationContext, policy: RegistrationPolicy) {
  const { response, options, retryDeadline, prepare, passkeyName } = context;
  const store = policy.kind === "existing-vault" ? policy.store : undefined;
  const pair = await prepareDeviceIdentity(store, options.deviceId);
  const credential = await optionalRegistrationPrf(response, options.rp.id);
  const prepared = await prepare(credential, pair);
  const deviceProof = await buildDeviceProof(pair, "register", options.challenge);
  const body = {
    response: serverResponse(response),
    bundle: prepared.bundle,
    deviceProof,
    recoveryPublicKey: prepared.recoveryPublicKey,
    ...(passkeyName ? { passkeyName } : {}),
    ...(prepared.encryptedDisplayName
      ? { encryptedDisplayName: prepared.encryptedDisplayName }
      : {}),
    deviceGrant: prepared.deviceGrant,
  };
  const session =
    policy.kind === "new-vault"
      ? await verifyNewRegistration(body, retryDeadline, policy.signal)
      : await api.v1.auth.register.verify(body);
  if (store) await commitDeviceIdentity(store, pair);
  return { session, bundle: prepared.bundle, devicePair: pair, registration: response };
}

async function beginRegistration(
  bundleId: string,
  control?: RegistrationControl,
  accountDisplayName?: string,
) {
  const normalizedDisplayName =
    accountDisplayName !== undefined
      ? v.parse(accountDisplayNameSchema, accountDisplayName)
      : undefined;
  const options = await api.v1.auth.register.options(
    {
      bundleId,
      ...(normalizedDisplayName ? { displayName: normalizedDisplayName } : {}),
    },
    control?.signal,
  );
  control?.signal?.throwIfAborted();
  const { expiresInMs, ...optionsJSON } = options;
  const retryDeadline = performance.now() + expiresInMs;
  if (expiresInMs === 0 && control) throw new Error("登録の有効期限が切れました");
  control?.onStage?.("ceremony");
  const response = await startRegistration({
    optionsJSON: { ...optionsJSON, extensions: { prf: {} } },
  });
  return { response, options, retryDeadline };
}

export async function registerPasskey(
  bundle: KeyBundle | undefined,
  prepare: PrepareRegistration,
  passkeyName: string | undefined,
  policy: RegistrationPolicy,
) {
  if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
  const control = policy.kind === "new-vault" ? policy : undefined;
  const registration = await beginRegistration(bundle.id, control, policy.accountDisplayName);
  try {
    control?.onStage?.("credential");
    control?.signal?.throwIfAborted();
    return await completeRegistration({ ...registration, prepare, passkeyName }, policy);
  } catch (error) {
    if (policy.kind === "new-vault" && !(error instanceof RegistrationIncompleteError))
      throw new RegistrationIncompleteError("unregistered");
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

export async function withSessionChange<T>(action: () => Promise<T>, signal?: AbortSignal) {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  signal?.throwIfAborted();
  return browser.locks ? browser.locks.request("veylo-session", { signal }, action) : action();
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

function buildPasskeyOptionsBody(options?: {
  displayName?: string;
  expectedUserId?: string;
  expectedEncryptedDisplayName?: Envelope | null;
}) {
  const displayName =
    options?.displayName !== undefined
      ? v.parse(accountDisplayNameSchema, options.displayName)
      : undefined;
  return {
    ...(displayName ? { displayName } : {}),
    ...(options?.expectedUserId ? { expectedUserId: options.expectedUserId } : {}),
    ...(options?.expectedEncryptedDisplayName !== undefined
      ? { expectedEncryptedDisplayName: options.expectedEncryptedDisplayName }
      : {}),
  };
}

export async function registerSpare(options?: {
  passkeyName?: string;
  displayName?: string;
  expectedUserId?: string;
  expectedEncryptedDisplayName?: Envelope | null;
  prepareUnlock?: (key: PasskeyKey) => Promise<{ bundle: KeyBundle; baseVersion: number }>;
}): Promise<(KeyVersion & { registration: Registration }) | void> {
  const regOptions = await api.v1.auth.passkeys.options(buildPasskeyOptionsBody(options));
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
