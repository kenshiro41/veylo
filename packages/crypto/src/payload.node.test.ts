import * as fc from "fast-check";
import { deflateSync } from "fflate";
import { expect, it } from "vite-plus/test";
import {
  MAX_ITEM_PLAINTEXT_BYTES,
  compressBytes,
  decodeItemPayload,
  decompressBytes,
  encodeItemPayload,
} from "./payload";

function incompressibleString(bytes: number) {
  const alphabet =
    "!#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[]^_`abcdefghijklmnopqrstuvwxyz{|}~";
  let state = 0x12345678;
  return Array.from({ length: bytes }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return alphabet[(state >>> 16) % alphabet.length];
  }).join("");
}

it("round-trips small payloads uncompressed and larger payloads with deflate framing", () => {
  const small = { title: "ok" };
  const encodedSmall = encodeItemPayload(small);
  expect(encodedSmall[0]).not.toBe(0x00);
  expect(decodeItemPayload(encodedSmall)).toStrictEqual(small);

  const large = { title: "compressed", body: "同期データ・".repeat(120) };
  const encodedLarge = encodeItemPayload(large);
  expect(encodedLarge[0]).toBe(0x00);
  expect(encodedLarge[1]).toBe(0x01);
  expect(encodedLarge.byteLength).toBeLessThan(JSON.stringify(large).length);
  expect(decodeItemPayload(encodedLarge)).toStrictEqual(large);
});

it("keeps previously compressible pages within the encrypted content limit", () => {
  let state = 42;
  const page = Array.from({ length: 440_000 }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % 1023;
  });
  const payload = encodeItemPayload(page);
  expect(payload.length + 16).toBeLessThanOrEqual(750_000);
  expect(JSON.stringify(decodeItemPayload(payload))).toBe(JSON.stringify(page));
});

it("round-trips high-entropy payloads and raw incompressible byte buffers", () => {
  const randomPayload = { data: incompressibleString(260) };
  const rawJson = new TextEncoder().encode(JSON.stringify(randomPayload));
  const encoded = encodeItemPayload(randomPayload);
  expect(encoded.byteLength).toBeLessThanOrEqual(rawJson.byteLength);
  expect(decodeItemPayload(encoded)).toStrictEqual(randomPayload);

  const randomBytes = Uint8Array.from({ length: 256 }, (_, index) => index);
  expect(decompressBytes(compressBytes(randomBytes))).toStrictEqual(randomBytes);
});

it("rejects plaintext payloads exceeding MAX_ITEM_PLAINTEXT_BYTES", () => {
  expect(() => encodeItemPayload("a".repeat(MAX_ITEM_PLAINTEXT_BYTES))).toThrow("大きすぎ");
  expect(() => decodeItemPayload(new Uint8Array(MAX_ITEM_PLAINTEXT_BYTES + 1))).toThrow(
    SyntaxError,
  );
});

it("round-trips bounded Unicode and nested JSON with a reproducible seed", async () => {
  const text = fc.string({
    unit: fc.constantFrom("a", "界", "🧪", "e\u0301", "\n", "\u0000", '"', "\\"),
    maxLength: 400,
  });
  await fc.assert(
    fc.property(fc.record({ title: text, body: fc.array(text, { maxLength: 4 }) }), (value) => {
      expect(decodeItemPayload(encodeItemPayload(value))).toStrictEqual({ ...value });
    }),
    { seed: 20261126, numRuns: 40 },
  );
});

it("accepts the exact plaintext byte limit and rejects one additional UTF-8 byte", () => {
  const value = "界".repeat(Math.floor((MAX_ITEM_PLAINTEXT_BYTES - 2) / 3));
  const remaining = MAX_ITEM_PLAINTEXT_BYTES - 2 - new TextEncoder().encode(value).byteLength;
  const atLimit = value + "a".repeat(remaining);
  const encoded = encodeItemPayload(atLimit);
  expect(encoded[0]).toBe(0x00);
  expect(decodeItemPayload(encoded)).toBe(atLimit);
  expect(() => encodeItemPayload(atLimit + "a")).toThrow("大きすぎ");
});

it("accepts an exact decompression budget but rejects a one-byte overflow", () => {
  const bytes = new Uint8Array(1024).fill(7);
  const compressed = compressBytes(bytes);
  expect(decompressBytes(compressed, bytes.length)).toStrictEqual(bytes);
  expect(() => decompressBytes(new Uint8Array(0))).toThrow(SyntaxError);
  const bombDeflate = deflateSync(new Uint8Array(MAX_ITEM_PLAINTEXT_BYTES + 1024));
  expect(() => decompressBytes(bombDeflate, 1024)).toThrow(SyntaxError);
  expect(() => decompressBytes(compressed, bytes.length - 1)).toThrow(SyntaxError);
});
