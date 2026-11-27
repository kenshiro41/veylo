import type {
  startAuthentication,
  startRegistration,
} from "../../apps/web/node_modules/@simplewebauthn/browser";
import { encode, decode } from "../../packages/crypto/src/index";

type RegistrationOptions = Parameters<typeof startRegistration>[0]["optionsJSON"];
type AuthenticationOptions = Parameters<typeof startAuthentication>[0]["optionsJSON"];
type Registration = Awaited<ReturnType<typeof startRegistration>>;
type Assertion = Awaited<ReturnType<typeof startAuthentication>>;

const encoder = new TextEncoder();

export interface VirtualAuthenticatorOptions {
  origin?: string;
  rpId?: string;
  userVerified?: boolean;
  userPresent?: boolean;
  counterStep?: number;
  withPrf?: boolean;
}

export interface VirtualPasskeyEntry {
  id: string;
  userId: string;
  keyPair: CryptoKeyPair;
  publicKeySpkiB64: string;
  prfSecret: Uint8Array<ArrayBuffer>;
  counter: number;
}

function toDerInt(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) start++;
  const slice = raw.subarray(start);
  const needsPad = (slice[0] & 0x80) !== 0;
  const out = new Uint8Array((needsPad ? 1 : 0) + slice.length);
  if (needsPad) out.set(slice, 1);
  else out.set(slice, 0);
  return out;
}

function p1363ToDer(sig: Uint8Array): Uint8Array<ArrayBuffer> {
  const r = toDerInt(sig.subarray(0, 32));
  const s = toDerInt(sig.subarray(32, 64));
  const len = 2 + r.length + 2 + s.length;
  const der = new Uint8Array(2 + len);
  der[0] = 0x30;
  der[1] = len;
  der[2] = 0x02;
  der[3] = r.length;
  der.set(r, 4);
  der[4 + r.length] = 0x02;
  der[5 + r.length] = s.length;
  der.set(s, 6 + r.length);
  return der;
}

async function buildAuthData(rpId: string, flags: number, counter: number) {
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(rpId)));
  const data = new Uint8Array(37);
  data.set(rpIdHash, 0);
  data[32] = flags;
  new DataView(data.buffer).setUint32(33, counter, false);
  return data;
}

function resolveFlags(
  overrides: VirtualAuthenticatorOptions,
  defaults: Required<VirtualAuthenticatorOptions>,
) {
  const present = overrides.userPresent ?? defaults.userPresent;
  const verified = overrides.userVerified ?? defaults.userVerified;
  return (present ? 0x01 : 0) | (verified ? 0x04 : 0);
}

async function signAssertion(
  privateKey: CryptoKey,
  authData: Uint8Array,
  clientDataBytes: Uint8Array,
) {
  const clientDataHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new Uint8Array(clientDataBytes)),
  );
  const signed = new Uint8Array(authData.length + clientDataHash.length);
  signed.set(authData, 0);
  signed.set(clientDataHash, authData.length);
  const rawSig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, signed),
  );
  return p1363ToDer(rawSig);
}

export class VirtualPasskeyAuthenticator {
  readonly credentials = new Map<string, VirtualPasskeyEntry>();
  private defaults: Required<VirtualAuthenticatorOptions>;

  constructor(options: VirtualAuthenticatorOptions = {}) {
    this.defaults = {
      origin:
        options.origin ??
        (typeof window !== "undefined" ? window.location.origin : "http://localhost"),
      rpId:
        options.rpId ?? (typeof window !== "undefined" ? window.location.hostname : "localhost"),
      userVerified: options.userVerified ?? true,
      userPresent: options.userPresent ?? true,
      counterStep: options.counterStep ?? 1,
      withPrf: options.withPrf ?? true,
    };
  }

  private resolveEntry(options: AuthenticationOptions, credentialId?: string) {
    const allowedIds = options.allowCredentials?.map((item) => item.id) ?? [];
    const selectedId =
      credentialId ??
      allowedIds.find((id) => this.credentials.has(id)) ??
      this.credentials.keys().next().value;
    const entry = selectedId ? this.credentials.get(selectedId) : undefined;
    if (!entry) throw new Error("NotAllowedError: No matching virtual passkey credential");
    return entry;
  }

  readonly registerInput = (
    input: Parameters<typeof startRegistration>[0],
    overrides: VirtualAuthenticatorOptions = {},
  ) => this.register(input.optionsJSON, overrides);

  readonly authenticateInput = (
    input: Parameters<typeof startAuthentication>[0],
    overrides: VirtualAuthenticatorOptions & { credentialId?: string } = {},
  ) => this.authenticate(input.optionsJSON, overrides);

  async register(
    options: RegistrationOptions,
    overrides: VirtualAuthenticatorOptions = {},
  ): Promise<Registration> {
    const rpId = overrides.rpId ?? options.rp.id ?? this.defaults.rpId;
    const origin = overrides.origin ?? this.defaults.origin;
    const withPrf = overrides.withPrf ?? this.defaults.withPrf;
    const keyPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
      "sign",
      "verify",
    ]);
    const publicKeySpkiB64 = encode(
      new Uint8Array(await crypto.subtle.exportKey("spki", keyPair.publicKey)),
    );
    const id = encode(crypto.getRandomValues(new Uint8Array(32)));
    const prfSecret = crypto.getRandomValues(new Uint8Array(32));
    const userId = new TextDecoder().decode(decode(options.user.id));
    this.credentials.set(id, { id, userId, keyPair, publicKeySpkiB64, prfSecret, counter: 0 });
    const clientDataBytes = encoder.encode(
      JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin }),
    );
    const authenticatorData = encode(
      await buildAuthData(rpId, resolveFlags(overrides, this.defaults), 0),
    );
    return {
      id,
      rawId: id,
      type: "public-key",
      authenticatorAttachment: "platform",
      response: {
        clientDataJSON: encode(clientDataBytes),
        attestationObject: authenticatorData,
        authenticatorData,
        publicKey: publicKeySpkiB64,
        publicKeyAlgorithm: -7,
        transports: ["internal"],
      },
      clientExtensionResults: withPrf ? { prf: { enabled: true } } : {},
    };
  }

  async authenticate(
    options: AuthenticationOptions,
    overrides: VirtualAuthenticatorOptions & { credentialId?: string } = {},
  ): Promise<Assertion> {
    const entry = this.resolveEntry(options, overrides.credentialId);
    entry.counter += overrides.counterStep ?? this.defaults.counterStep;
    const rpId = overrides.rpId ?? options.rpId ?? this.defaults.rpId;
    const origin = overrides.origin ?? this.defaults.origin;
    const withPrf = overrides.withPrf ?? this.defaults.withPrf;
    const authData = await buildAuthData(
      rpId,
      resolveFlags(overrides, this.defaults),
      entry.counter,
    );
    const clientDataBytes = encoder.encode(
      JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin }),
    );
    const derSig = await signAssertion(entry.keyPair.privateKey, authData, clientDataBytes);
    return {
      id: entry.id,
      rawId: entry.id,
      type: "public-key",
      authenticatorAttachment: "platform",
      response: {
        clientDataJSON: encode(clientDataBytes),
        authenticatorData: encode(authData),
        signature: encode(derSig),
        userHandle: encode(encoder.encode(entry.userId)),
      },
      clientExtensionResults:
        withPrf && options.extensions?.prf
          ? { prf: { results: { first: entry.prfSecret.slice().buffer } } }
          : {},
    };
  }
}
