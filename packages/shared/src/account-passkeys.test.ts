import * as v from "valibot";
import { expect, it } from "vite-plus/test";
import {
  accountPasskeysSchema,
  loginOptionsResponseSchema,
  passkeySummarySchema,
  reauthOptionsResponseSchema,
  registerOptionsResponseSchema,
} from "./account-passkeys";
import * as shared from "./index";

const deviceId = "00000000-0000-0000-0000-000000000000";
const summary = { id: "credential", unlocks: true };

it("preserves public schema exports", () => {
  expect(shared.accountPasskeysSchema).toBe(accountPasskeysSchema);
  expect(shared.passkeySummarySchema).toBe(passkeySummarySchema);
  expect(shared.loginOptionsResponseSchema).toBe(loginOptionsResponseSchema);
  expect(shared.registerOptionsResponseSchema).toBe(registerOptionsResponseSchema);
  expect(shared.reauthOptionsResponseSchema).toBe(reauthOptionsResponseSchema);
});

it("validates passkey summaries and lists", () => {
  const entry = { ...summary, name: "Key", backedUp: true, lastUsedAt: null };
  expect(v.parse(accountPasskeysSchema, [entry])).toEqual([entry]);
  expect(v.safeParse(passkeySummarySchema, { ...summary, id: "" }).success).toBe(false);
  expect(v.safeParse(passkeySummarySchema, { ...summary, name: "a".repeat(101) }).success).toBe(false);
  expect(v.safeParse(accountPasskeysSchema, [{ ...summary, unlocks: "true" }]).success).toBe(false);
});

it("validates login and reauthentication device bindings", () => {
  const options = { challenge: "challenge", deviceId, enrollDeviceKey: true };
  expect(v.parse(loginOptionsResponseSchema, { ...options, newDevice: true })).toEqual({
    ...options,
    newDevice: true,
  });
  expect(v.parse(reauthOptionsResponseSchema, options)).toEqual(options);
  expect(
    v.safeParse(loginOptionsResponseSchema, { ...options, deviceId: "invalid" }).success,
  ).toBe(false);
  expect(v.safeParse(reauthOptionsResponseSchema, { ...options, challenge: "" }).success).toBe(false);
  expect(
    v.safeParse(reauthOptionsResponseSchema, { ...options, enrollDeviceKey: 1 }).success,
  ).toBe(false);
});

it("requires valid registration expiry and WebAuthn options", () => {
  const options = {
    challenge: "challenge",
    deviceId,
    rp: { name: "Veylo" },
    user: { id: "user", name: "user", displayName: "User" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    expiresInMs: 0,
  };
  expect(v.parse(registerOptionsResponseSchema, options)).toEqual(options);
  expect(
    v.safeParse(registerOptionsResponseSchema, { ...options, expiresInMs: -1 }).success,
  ).toBe(false);
  expect(
    v.safeParse(registerOptionsResponseSchema, { ...options, expiresInMs: 1.5 }).success,
  ).toBe(false);
  expect(v.safeParse(registerOptionsResponseSchema, { ...options, rp: null }).success).toBe(false);
});
