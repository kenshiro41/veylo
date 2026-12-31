import { expect, it } from "vite-plus/test";
import { decode, encode } from "./primitives";

it("round-trips every byte through unpadded URL-safe base64 including empty input", () => {
  for (const bytes of [
    new Uint8Array(),
    new Uint8Array([255]),
    new Uint8Array([251, 255]),
    Uint8Array.from({ length: 256 }, (_, i) => i),
  ]) {
    expect(encode(bytes)).toMatch(/^[A-Za-z0-9_-]*$/);
    expect(decode(encode(bytes))).toStrictEqual(bytes);
  }
  expect(encode(new Uint8Array([251, 255]))).toBe("-_8");
});
it("rejects an invalid base64url length", () => {
  expect(() => decode("A")).toThrow(expect.objectContaining({ name: "InvalidCharacterError" }));
});
it.for(["Zg==", "Zg\n", "+/8", "Zh", "Zm9"])("rejects noncanonical base64url: %j", (value) =>
  expect(() => decode(value)).toThrow("Base64url 形式が不正です"),
);

it("preserves subarray boundaries across encoding chunks", () => {
  const bytes = Uint8Array.from({ length: 65540 }, (_, i) => i).subarray(1, -2);
  const canonical = Buffer.from(bytes).toString("base64url");
  expect(encode(bytes)).toBe(canonical);
  expect(decode(canonical)).toStrictEqual(bytes);
});
