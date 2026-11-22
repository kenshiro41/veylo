import { expect, it } from "vite-plus/test";
import { randomToken, tokenHash, REAUTH_LIFETIME, SESSION_LIFETIME } from "./index";

it("generates independent 256-bit tokens safe for cookies and URLs", () => {
  const tokens = Array.from({ length: 100 }, randomToken);
  expect(new Set(tokens).size).toBe(100);
  for (const token of tokens) {
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(atob(token.replaceAll("-", "+").replaceAll("_", "/")).length).toBe(32);
  }
});

it.each([
  ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ["abc", "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"],
])("hashes %j using the SHA-256 known-answer vector", async (input, expected) => {
  expect(await tokenHash(input)).toBe(expected);
});

it("hashes all UTF-8 bytes deterministically without trimming", async () => {
  expect(await tokenHash("秘密🔑")).toBe(await tokenHash("秘密🔑"));
  expect(await tokenHash("秘密🔑 ")).not.toBe(await tokenHash("秘密🔑"));
  expect(await tokenHash("秘密🔒")).not.toBe(await tokenHash("秘密🔑"));
  expect(SESSION_LIFETIME).toBe(604_800_000);
  expect(REAUTH_LIFETIME).toBe(300_000);
});
