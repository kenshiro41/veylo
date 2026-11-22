import { expect, it } from "vite-plus/test";
import { deflateSync } from "fflate";
import {
  MAX_ITEM_PLAINTEXT_BYTES,
  compressBytes,
  decodeItemPayload,
  decompressBytes,
  encodeItemPayload,
} from "./payload";
import { decryptItem, encryptItem, open, seal } from "./index";

async function itemCryptoKey() {
  return crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

function incompressibleString(bytes: number) {
  const alphabet =
    "!#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~";
  const raw = new Uint8Array(bytes);
  for (let offset = 0; offset < bytes; offset += 65_536) {
    crypto.getRandomValues(raw.subarray(offset, Math.min(offset + 65_536, bytes)));
  }
  return Array.from(raw, (byte) => alphabet[byte % alphabet.length]).join("");
}

it("round-trips small payloads uncompressed and larger payloads with deflate framing", () => {
  const small = { title: "ok" };
  const encodedSmall = encodeItemPayload(small);
  expect(encodedSmall[0]).not.toBe(0x00);
  expect(decodeItemPayload(encodedSmall)).toEqual(small);

  const large = { title: "compressed", body: "同期データ・".repeat(120) };
  const encodedLarge = encodeItemPayload(large);
  expect(encodedLarge[0]).toBe(0x00);
  expect(encodedLarge[1]).toBe(0x01);
  expect(encodedLarge.byteLength).toBeLessThan(JSON.stringify(large).length);
  expect(decodeItemPayload(encodedLarge)).toEqual(large);
});

it("round-trips high-entropy payloads and raw incompressible byte buffers", () => {
  const randomPayload = { data: incompressibleString(260) };
  const rawJson = new TextEncoder().encode(JSON.stringify(randomPayload));
  const encoded = encodeItemPayload(randomPayload);
  expect(encoded.byteLength).toBeLessThanOrEqual(rawJson.byteLength);
  expect(decodeItemPayload(encoded)).toEqual(randomPayload);

  const randomBytes = crypto.getRandomValues(new Uint8Array(256));
  expect(decompressBytes(compressBytes(randomBytes))).toEqual(randomBytes);
});

it("accepts legacy uncompressed JSON ciphertexts and shrinks compressed items via encryptItem", async () => {
  const key = await itemCryptoKey();
  const vaultId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const legacyValue = { id, title: "legacy", body: "repeat-".repeat(200) };
  const legacyItem = await encryptItem(key, vaultId, 1, id, legacyValue);
  const raw = await open(
    key,
    legacyItem.wrappedKey,
    JSON.stringify([
      "veylo",
      1,
      "item-key",
      legacyItem.vaultId,
      legacyItem.id,
      legacyItem.revisionId,
      legacyItem.keyVersion,
      legacyItem.updatedAt,
      legacyItem.deleted,
    ]),
  );
  try {
    const contentKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
    legacyItem.content = await seal(
      contentKey,
      new TextEncoder().encode(JSON.stringify(legacyValue)),
      JSON.stringify([
        "veylo",
        1,
        "content",
        legacyItem.vaultId,
        legacyItem.id,
        legacyItem.revisionId,
        legacyItem.keyVersion,
        legacyItem.updatedAt,
        legacyItem.deleted,
      ]),
    );
  } finally {
    raw.fill(0);
  }
  expect(await decryptItem(key, legacyItem)).toEqual(legacyValue);

  const compressedItem = await encryptItem(key, vaultId, 1, id, legacyValue);
  expect(compressedItem.content.data.length).toBeLessThan(legacyItem.content.data.length / 3);
  expect(await decryptItem(key, compressedItem)).toEqual(legacyValue);
});

it("rejects malformed payload markers, truncated deflate, garbage, and decompression bombs with SyntaxError", async () => {
  const key = await itemCryptoKey();
  const vaultId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const valid = await encryptItem(key, vaultId, 1, id, { title: "base" });
  const raw = await open(
    key,
    valid.wrappedKey,
    JSON.stringify([
      "veylo",
      1,
      "item-key",
      valid.vaultId,
      valid.id,
      valid.revisionId,
      valid.keyVersion,
      valid.updatedAt,
      valid.deleted,
    ]),
  );
  const contentKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
  raw.fill(0);
  const contentAad = JSON.stringify([
    "veylo",
    1,
    "content",
    valid.vaultId,
    valid.id,
    valid.revisionId,
    valid.keyVersion,
    valid.updatedAt,
    valid.deleted,
  ]);
  const compressed = compressBytes(
    new TextEncoder().encode(JSON.stringify({ ok: "x".repeat(400) })),
  );
  const bombDeflate = deflateSync(new Uint8Array(MAX_ITEM_PLAINTEXT_BYTES + 1024));
  const invalidPayloads = [
    new Uint8Array([0x00]),
    new Uint8Array([0x00, 0x02, 0x01]),
    new Uint8Array([0x00, 0x01]),
    new Uint8Array([0x00, 0x01, 0xff, 0xff, 0xff]),
    new Uint8Array([0x00, 0x01, ...compressed.subarray(0, compressed.length - 4)]),
    new Uint8Array([0x00, 0x01, ...bombDeflate]),
  ];
  for (const bad of invalidPayloads) {
    expect(() => decodeItemPayload(bad)).toThrow(SyntaxError);
    const tampered = { ...valid, content: await seal(contentKey, bad, contentAad) };
    await expect(decryptItem(key, tampered)).rejects.toThrow(SyntaxError);
  }
  expect(() => decompressBytes(new Uint8Array(0))).toThrow(SyntaxError);
  expect(() => decompressBytes(bombDeflate, 1024)).toThrow(SyntaxError);
  expect(() => decodeItemPayload(new Uint8Array(MAX_ITEM_PLAINTEXT_BYTES + 1))).toThrow(
    SyntaxError,
  );
});

it("rejects plaintext payloads exceeding MAX_ITEM_PLAINTEXT_BYTES", () => {
  expect(() => encodeItemPayload("a".repeat(MAX_ITEM_PLAINTEXT_BYTES))).toThrow("大きすぎ");
});
