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
it.for(["Zg==", "Zg\n", "+/8", "Zh", "Zm9", "A"])("rejects noncanonical base64url: %j", (value) =>
  expect(() => decode(value)).toThrow(),
);
