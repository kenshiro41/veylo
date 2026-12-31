import { expect, it } from "vite-plus/test";
import { aes, open, seal } from "./primitives";

function decodeBase64Url(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}

it("opens a fixed AES-256-GCM ciphertext and rejects a different key or AAD", async () => {
  const key = await aes(new Uint8Array(32));
  const envelope = {
    v: 1,
    iv: "AAAAAAAAAAAAAAAA",
    data: "zqdAPU1ga24HTsXTuvOdGNDRyKeZmWvwJluYtdSKuRk",
  };
  expect(await open(key, envelope, "")).toStrictEqual(new Uint8Array(16));
  await expect(open(key, envelope, "different context")).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
  const wrongKey = await aes(new Uint8Array(32).fill(1));
  await expect(open(wrongKey, envelope, "")).rejects.toThrow(
    expect.objectContaining({ name: "OperationError" }),
  );
});

it("seals a message that an independent Web Crypto consumer can authenticate", async () => {
  const raw = new Uint8Array(32).fill(1);
  const key = await aes(raw);
  const independentKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);
  const plaintext = new TextEncoder().encode("同期");
  const aad = "independent context";
  const envelope = await seal(key, plaintext, aad);
  const result = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: decodeBase64Url(envelope.iv),
      additionalData: new TextEncoder().encode(aad),
    },
    independentKey,
    decodeBase64Url(envelope.data),
  );
  expect(new Uint8Array(result)).toStrictEqual(plaintext);
});
