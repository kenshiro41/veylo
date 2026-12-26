import * as v from "valibot";
import { passkeyDeviceTypeSchema } from "./device-auth";
import { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
import { credentialIdSchema, idSchema } from "./primitives";
import { checkedLooseObject, checkedObject } from "./validation";

export const passkeySummarySchema = checkedObject({
  id: credentialIdSchema,
  unlocks: v.boolean(),
  name: v.optional(v.pipe(v.string(), v.maxLength(100))),
  deviceType: v.optional(passkeyDeviceTypeSchema),
  backedUp: v.optional(v.boolean()),
  createdAt: v.optional(v.pipe(v.number(), v.finite())),
  lastUsedAt: v.optional(v.nullable(v.pipe(v.number(), v.finite()))),
});
export const accountPasskeysSchema = v.array(passkeySummarySchema);
export type PasskeySummary = v.InferOutput<typeof passkeySummarySchema>;
export type PasskeyResponse = {
  id: string;
  rawId: string;
  type: string;
  response: object;
  clientExtensionResults: Record<string, unknown>;
};
export { authenticationOptionsSchema, registrationOptionsSchema } from "./passkey-options";
export const loginOptionsResponseSchema = checkedLooseObject({
  ...authenticationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
  newDevice: v.optional(v.boolean()),
  enrollDeviceKey: v.optional(v.boolean()),
});
export const registerOptionsResponseSchema = checkedLooseObject({
  ...registrationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
  expiresInMs: v.pipe(v.number(), v.integer(), v.minValue(0)),
});
export const reauthOptionsResponseSchema = checkedLooseObject({
  ...authenticationOptionsSchema.pipe[1].entries,
  deviceId: idSchema,
  enrollDeviceKey: v.optional(v.boolean()),
});
