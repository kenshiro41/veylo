import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import {
  authenticationOptionsSchema,
  idSchema,
  passkeyRevokeResponseSchema,
  recordSchema,
} from "./index";
import { loginOptionsBodySchema, syncCursorSchema } from "./requests";

it("rejects arrays even for schemas whose fields are all optional", () => {
  const array = Object.assign([], { expectedUserId: crypto.randomUUID() });
  expect(v.safeParse(loginOptionsBodySchema, []).success).toBe(false);
  expect(v.safeParse(loginOptionsBodySchema, array).success).toBe(false);
  expect(v.safeParse(passkeyRevokeResponseSchema, []).success).toBe(false);
});

it("retains unknown WebAuthn options and rejects invalid nested objects", () => {
  const options = { challenge: "challenge", extensions: { prf: {} }, future: true };
  expect(v.parse(authenticationOptionsSchema, options)).toStrictEqual(options);
  expect(
    v.safeParse(authenticationOptionsSchema, { ...options, allowCredentials: [[]] }).success,
  ).toBe(false);
});

it("preserves string records while rejecting arrays and non-plain objects", () => {
  expect(v.parse(recordSchema, { constructor: 1, prototype: 2, extra: null })).toStrictEqual({
    extra: null,
  });
  for (const value of [[], new Date(), new Map()]) {
    expect(v.safeParse(recordSchema, value).success).toBe(false);
  }
  expect(v.parse(recordSchema, JSON.parse('{"__proto__":{"polluted":true},"ok":1}'))).toStrictEqual(
    {
      ok: 1,
    },
  );
});

it("validates UUID and decimal sync cursor boundaries", () => {
  expect(v.safeParse(idSchema, "ffffffff-ffff-ffff-ffff-ffffffffffff").success).toBe(true);
  expect(v.safeParse(idSchema, "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF").success).toBe(false);
  expect(v.safeParse(idSchema, "00000000-0000-0000-0000-000000000000").success).toBe(true);
  expect(v.parse(syncCursorSchema, "0")).toBe(0);
  expect(v.parse(syncCursorSchema, "12")).toBe(12);
  expect(v.parse(syncCursorSchema, String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  for (const value of ["-1", "1.5", "Infinity", "1e3", "0x10", "", " "]) {
    expect(v.safeParse(syncCursorSchema, value).success).toBe(false);
  }
  for (const value of [null, true, [], 0, Symbol("cursor"), "9007199254740992"]) {
    expect(v.safeParse(syncCursorSchema, value).success).toBe(false);
  }
});

it("drops unsafe WebAuthn keys while keeping ordinary extensions", () => {
  const input = {
    challenge: "challenge",
    constructor: 1,
    prototype: 2,
    future: true,
    allowCredentials: [{ id: "credential", type: "public-key", prototype: "extension" }],
  };
  Object.defineProperty(input, "__proto__", { value: { polluted: true }, enumerable: true });
  const output = v.parse(authenticationOptionsSchema, input);
  expect(output).toStrictEqual({
    challenge: "challenge",
    future: true,
    allowCredentials: [{ id: "credential", type: "public-key" }],
  });
  expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
  expect(Object.hasOwn(output, "__proto__")).toBe(false);
});
