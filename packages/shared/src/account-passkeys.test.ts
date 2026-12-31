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
  expect(v.parse(accountPasskeysSchema, [entry])).toStrictEqual([entry]);
  expect(v.safeParse(passkeySummarySchema, { ...summary, id: "" }).success).toBe(false);
  const longName = { ...summary, name: "a".repeat(101) };
  expect(v.safeParse(passkeySummarySchema, longName).success).toBe(false);
  const invalidSummary = { ...summary, unlocks: "true" };
  expect(v.safeParse(accountPasskeysSchema, [invalidSummary]).success).toBe(false);
});

it("validates login and reauthentication device bindings", () => {
  const options = { challenge: "challenge", deviceId, enrollDeviceKey: true };
  expect(v.parse(loginOptionsResponseSchema, { ...options, newDevice: true })).toStrictEqual({
    ...options,
    newDevice: true,
  });
  expect(v.parse(reauthOptionsResponseSchema, options)).toStrictEqual(options);
  const invalidDevice = { ...options, deviceId: "invalid" };
  const emptyChallenge = { ...options, challenge: "" };
  const invalidEnrollment = { ...options, enrollDeviceKey: 1 };
  expect(v.safeParse(loginOptionsResponseSchema, invalidDevice).success).toBe(false);
  expect(v.safeParse(reauthOptionsResponseSchema, emptyChallenge).success).toBe(false);
  expect(v.safeParse(reauthOptionsResponseSchema, invalidEnrollment).success).toBe(false);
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
  expect(v.parse(registerOptionsResponseSchema, options)).toStrictEqual(options);
  const negativeExpiry = { ...options, expiresInMs: -1 };
  const fractionalExpiry = { ...options, expiresInMs: 1.5 };
  const invalidRp = { ...options, rp: null };
  expect(v.safeParse(registerOptionsResponseSchema, negativeExpiry).success).toBe(false);
  expect(v.safeParse(registerOptionsResponseSchema, fractionalExpiry).success).toBe(false);
  expect(v.safeParse(registerOptionsResponseSchema, invalidRp).success).toBe(false);
});
