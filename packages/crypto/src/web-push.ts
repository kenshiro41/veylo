import { ECDH_ALGO } from "./grant-key";
import { ECDSA_ALGO, ECDSA_SIGN } from "./legacy-auth";
import { decode, encode, encoder, random } from "./primitives";

type PushKeys = { p256dh: string; auth: string };
type VapidConfig = { publicKey: string; privateKey: string; subject: string };

function publicPoint(value: string) {
  const point = decode(value);
  if (point.length !== 65 || point[0] !== 4) throw new Error("P-256 公開鍵が不正です");
  return point;
}

async function importSubscriber(keys: PushKeys) {
  const point = publicPoint(keys.p256dh);
  const key = await crypto.subtle.importKey("raw", point, ECDH_ALGO, false, []);
  const auth = decode(keys.auth);
  if (auth.length !== 16) {
    auth.fill(0);
    throw new Error("Push 認証シークレットが不正です");
  }
  return { key, point, auth };
}

export async function validatePushKeys(keys: PushKeys): Promise<void> {
  const subscriber = await importSubscriber(keys);
  subscriber.auth.fill(0);
}

async function hkdfSource(bytes: ArrayBuffer) {
  try {
    return await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveBits", "deriveKey"]);
  } finally {
    new Uint8Array(bytes).fill(0);
  }
}

async function contentSource(sender: CryptoKeyPair, senderPoint: Uint8Array, keys: PushKeys) {
  const { key, point, auth } = await importSubscriber(keys);
  try {
    const secret = await hkdfSource(
      await crypto.subtle.deriveBits({ name: "ECDH", public: key }, sender.privateKey, 256),
    );
    // RFC 8291 §3.4 binds both public keys in receiver, sender order.
    const info = new Uint8Array([...encoder.encode("WebPush: info\0"), ...point, ...senderPoint]);
    return hkdfSource(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt: auth, info },
        secret,
        256,
      ),
    );
  } finally {
    auth.fill(0);
  }
}

export async function encryptPush(
  payload: Uint8Array,
  keys: PushKeys,
): Promise<Uint8Array<ArrayBuffer>> {
  // A single 4096-byte message includes the 86-byte header, delimiter and 16-byte tag.
  if (payload.length > 3993) throw new Error("Push ペイロードが大きすぎます");
  const sender = await crypto.subtle.generateKey(ECDH_ALGO, false, ["deriveBits"]);
  const point = new Uint8Array(await crypto.subtle.exportKey("raw", sender.publicKey));
  const source = await contentSource(sender, point, keys);
  const salt = random(16);
  const params = { name: "HKDF", hash: "SHA-256", salt };
  const key = await crypto.subtle.deriveKey(
    { ...params, info: encoder.encode("Content-Encoding: aes128gcm\0") },
    source,
    { name: "AES-GCM", length: 128 },
    false,
    ["encrypt"],
  );
  const iv = await crypto.subtle.deriveBits(
    { ...params, info: encoder.encode("Content-Encoding: nonce\0") },
    source,
    96,
  );
  const plaintext = new Uint8Array([...payload, 2]);
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext);
    // RFC 8188 header: salt, big-endian record size 4096, key length, key.
    return new Uint8Array([
      ...salt,
      0,
      0,
      16,
      0,
      point.length,
      ...point,
      ...new Uint8Array(ciphertext),
    ]);
  } finally {
    plaintext.fill(0);
  }
}

export async function vapidAuthorization(endpoint: string, config: VapidConfig): Promise<string> {
  const { subject, publicKey, privateKey } = config;
  const contact = new URL(subject);
  if (
    !/^mailto:[^\s@/?#]+@[^\s@/?#]+$/.test(subject) &&
    !(contact.protocol === "https:" && !contact.username && !contact.password)
  ) {
    throw new Error("VAPID 連絡先が不正です");
  }
  const point = publicPoint(publicKey);
  const verifier = await crypto.subtle.importKey("raw", point, ECDSA_ALGO, false, ["verify"]);
  const scalar = decode(privateKey);
  scalar.fill(0);
  if (scalar.length !== 32) throw new Error("VAPID 秘密鍵が不正です");
  const signer = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      x: encode(point.subarray(1, 33)),
      y: encode(point.subarray(33)),
      d: privateKey,
    },
    ECDSA_ALGO,
    false,
    ["sign"],
  );
  const header = encode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 43200,
    sub: subject,
  };
  const token = header + "." + encode(encoder.encode(JSON.stringify(claims)));
  const data = encoder.encode(token);
  const signature = await crypto.subtle.sign(ECDSA_SIGN, signer, data);
  // JWK import does not consistently check that the private scalar matches the public point.
  if (!(await crypto.subtle.verify(ECDSA_SIGN, verifier, signature, data))) {
    throw new Error("VAPID 鍵ペアが一致しません");
  }
  return `vapid t=${token}.${encode(new Uint8Array(signature))}, k=${publicKey}`;
}
