import {
  type KeyBundle,
  type Session,
  authenticationOptionsSchema,
  registrationOptionsSchema,
  sessionSchema,
} from "@veylo/shared";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { derivePasskeyKey, encode } from "@veylo/crypto";
import { request } from "@veylo/api-client";

type Assertion = Awaited<ReturnType<typeof startAuthentication>>;
type Registration = Awaited<ReturnType<typeof startRegistration>>;
export type PasskeyKey = { id: string; key: CryptoKey };
export const missingPRF =
  "このパスキーでは解除用の応答を取得できません。別のパスキーか復旧キーを使ってください";
const prf = { eval: { first: new TextEncoder().encode("veylo:vault-unlock:1") } };

function serverResponse(credential: Assertion | Registration) {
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

async function login() {
  const options = authenticationOptionsSchema.parse(await request("/auth/login/options", {}));
  const assertion = await startAuthentication({ optionsJSON: { ...options, extensions: { prf } } });
  const key = await readPasskeyKey(assertion);
  const session = sessionSchema.parse(
    await request("/auth/login/verify", serverResponse(assertion)),
  );
  return { session, key };
}

export async function authenticate(
  mode: "register" | "login",
  bundle?: KeyBundle,
  activate?: (key: PasskeyKey) => Promise<KeyBundle>,
): Promise<{ session: Session; key?: PasskeyKey; bundle?: KeyBundle }> {
  if (mode === "login") return login();
  if (!bundle) throw new Error("先にこの端末で保管庫を作成してください");
  const options = registrationOptionsSchema.parse(
    await request("/auth/register/options", { bundleId: bundle.id }),
  );
  const response = await startRegistration({
    optionsJSON: { ...options, extensions: { prf: {} } },
  });
  const candidate = activate
    ? await activate(await testRegistration(response, options.rp.id))
    : bundle;
  const session = sessionSchema.parse(
    await request("/auth/register/verify", {
      response: serverResponse(response),
      bundle: candidate,
    }),
  );
  return { session, bundle: candidate };
}

async function testRegistration(response: Registration, rpId?: string) {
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
  if (!key || key.id !== response.id) throw new Error(missingPRF);
  return key;
}

export function withSessionChange<T>(action: () => Promise<T>) {
  const browser: Partial<Pick<Navigator, "locks">> = navigator;
  return browser.locks ? browser.locks.request("veylo-session", action) : action();
}

export function reauthenticate() {
  return withSessionChange(() => assertPasskey(false));
}

export async function assertPasskey(withPRF: boolean) {
  const options = authenticationOptionsSchema.parse(await request("/auth/reauth/options", {}));
  const assertion = await startAuthentication({
    optionsJSON: withPRF ? { ...options, extensions: { prf } } : options,
  });
  const key = withPRF ? await readPasskeyKey(assertion) : undefined;
  await request("/auth/reauth/verify", serverResponse(assertion));
  return key;
}

export async function registerSpare(
  verify?: (key: PasskeyKey) => Promise<{ bundle: KeyBundle; baseVersion: number }>,
) {
  const options = registrationOptionsSchema.parse(await request("/auth/passkeys/options", {}));
  const response = await startRegistration({
    optionsJSON: { ...options, extensions: { prf: {} } },
  });
  const registration = serverResponse(response);
  if (!verify) return request("/auth/passkeys/verify", registration);
  const candidate = await verify(await testRegistration(response, options.rp.id));
  return request("/auth/passkeys/verify", { response: registration, ...candidate });
}
