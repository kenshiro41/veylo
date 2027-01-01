import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { requireValue } from "../../../tests/fixtures/required";
import { decode, encode, encoder, decoder } from "./primitives";
import { encryptPush, validatePushKeys, vapidAuthorization } from "./web-push";

// https://www.rfc-editor.org/rfc/rfc8291#appendix-A
const subscriber = {
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
};
const sender = {
  publicKey:
    "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  privateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
};

it("matches the complete RFC 8291 Appendix A header and ciphertext", async () => {
  const point = decode(sender.publicKey);
  const algorithm = { name: "ECDH", namedCurve: "P-256" };
  const publicKey = await crypto.subtle.importKey("raw", point, algorithm, true, []);
  const jwk = await crypto.subtle.exportKey("jwk", publicKey);
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { ...jwk, key_ops: ["deriveBits"], d: sender.privateKey },
    algorithm,
    false,
    ["deriveBits"],
  );
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(crypto.subtle, "generateKey").mockResolvedValueOnce({ publicKey, privateKey });
  vi.spyOn(crypto, "getRandomValues").mockReturnValueOnce(decode("DGv6ra1nlYgDCS1FRnbzlw"));
  const body = await encryptPush(
    encoder.encode("When I grow up, I want to be a watermelon"),
    subscriber,
  );
  expect(body.slice(0, 86)).toStrictEqual(
    decode(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    ),
  );
  expect(body.slice(86)).toStrictEqual(
    decode("8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ"),
  );
});

it("generates fresh salts and ECDH keys and bounds the message to one record", async () => {
  await validatePushKeys(subscriber);
  const bytes = new Uint8Array(3993);
  const first = await encryptPush(bytes, subscriber);
  const second = await encryptPush(bytes, subscriber);
  expect(first).toHaveLength(4096);
  expect(first.slice(0, 16)).not.toStrictEqual(second.slice(0, 16));
  expect(first.slice(21, 86)).not.toStrictEqual(second.slice(21, 86));
  await expect(encryptPush(new Uint8Array(3994), subscriber)).rejects.toThrow(
    "Push ペイロードが大きすぎます",
  );
});

it.for([
  { auth: encode(new Uint8Array(15)) },
  { auth: subscriber.auth + "=" },
  { p256dh: encode(new Uint8Array(65)) },
  { p256dh: encode(new Uint8Array([4, ...new Uint8Array(64)])) },
  { p256dh: sender.publicKey.slice(0, -1) },
])("rejects invalid subscription keys at registration and delivery: %j", async (bad) => {
  const keys = { ...subscriber, ...bad };
  await expect(validatePushKeys(keys)).rejects.toBeInstanceOf(Error);
  await expect(encryptPush(new Uint8Array(1), keys)).rejects.toBeInstanceOf(Error);
});

const endpoint = "https://push.example.com/send/device";
it.for(["mailto:admin@example.com", "https://example.com/contact"])(
  "signs and verifies RFC 8292 credentials for %s",
  async (subject) => {
    const now = 1750000000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    onTestFinished(() => {
      clock.mockRestore();
    });
    const authorization = await vapidAuthorization(endpoint, { ...sender, subject });
    const match = requireValue(/^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(authorization));
    const header = requireValue(match[1]);
    const claims = requireValue(match[2]);
    const signature = decode(requireValue(match[3]));
    expect(match[4]).toBe(sender.publicKey);
    expect(JSON.parse(decoder.decode(decode(header)))).toStrictEqual({ alg: "ES256", typ: "JWT" });
    expect(JSON.parse(decoder.decode(decode(claims)))).toStrictEqual({
      aud: "https://push.example.com",
      sub: subject,
      exp: now + 43200,
    });
    expect(signature).toHaveLength(64);
    const key = await crypto.subtle.importKey(
      "raw",
      decode(sender.publicKey),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        key,
        signature,
        encoder.encode(header + "." + claims),
      ),
    ).toBe(true);
  },
);

it.for([
  { subject: "http://example.com" },
  { subject: "mailto:" },
  { subject: "https://user@example.com" },
  { publicKey: subscriber.p256dh },
  { publicKey: encode(new Uint8Array([4, ...new Uint8Array(64)])) },
  { privateKey: subscriber.auth },
])("rejects invalid VAPID credentials: %j", async (bad) => {
  await expect(
    vapidAuthorization(endpoint, { ...sender, subject: "mailto:contact@example.com", ...bad }),
  ).rejects.toBeInstanceOf(Error);
});
