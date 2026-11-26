import * as vb from "valibot";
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
  expect(vb.safeParse(loginOptionsBodySchema, []).success).toBe(false);
  expect(vb.safeParse(loginOptionsBodySchema, array).success).toBe(false);
  expect(vb.safeParse(passkeyRevokeResponseSchema, []).success).toBe(false);
  expect(vb.parse(loginOptionsBodySchema, { extra: true })).toEqual({});
});

it("retains unknown WebAuthn options and rejects invalid nested objects", () => {
  const options = { challenge: "challenge", extensions: { prf: {} }, future: true };
  expect(vb.parse(authenticationOptionsSchema, options)).toEqual(options);
  expect(
    vb.safeParse(authenticationOptionsSchema, { ...options, allowCredentials: [[]] }).success,
  ).toBe(false);
});

it("preserves string records while rejecting arrays and non-plain objects", () => {
  expect(vb.parse(recordSchema, { constructor: 1, prototype: 2, extra: null })).toEqual({
    constructor: 1,
    prototype: 2,
    extra: null,
  });
  for (const value of [[], new Date(), new Map(), { [Symbol("key")]: 1 }]) {
    expect(vb.safeParse(recordSchema, value).success).toBe(false);
  }
  expect(vb.parse(recordSchema, JSON.parse('{"__proto__":{"polluted":true},"ok":1}'))).toEqual({ ok: 1 });
});

it("maintains UUID and numeric coercion boundaries", () => {
  expect(vb.safeParse(idSchema, "ffffffff-ffff-ffff-ffff-ffffffffffff").success).toBe(true);
  expect(vb.safeParse(idSchema, "FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF").success).toBe(false);
  expect(vb.safeParse(idSchema, "00000000-0000-0000-0000-000000000000").success).toBe(true);
  expect(vb.parse(syncCursorSchema, "0")).toBe(0);
  expect(vb.parse(syncCursorSchema, String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  for (const value of ["-1", "1.5", "Infinity", Number.MAX_SAFE_INTEGER + 1, Symbol("cursor")]) {
    expect(vb.safeParse(syncCursorSchema, value).success).toBe(false);
  }
});
