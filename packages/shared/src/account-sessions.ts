import * as v from "valibot";
import { idSchema } from "./primitives";
import { checkedObject } from "./validation";

export const sessionManagementIdSchema = v.union([
  idSchema,
  v.pipe(v.string(), v.regex(/^[0-9a-f]{32}$/)),
]);
export const sessionListSchema = v.array(
  checkedObject({
    managementId: sessionManagementIdSchema,
    current: v.boolean(),
    deviceId: idSchema,
    createdAt: v.pipe(v.number(), v.safeInteger()),
    expiresAt: v.pipe(v.number(), v.safeInteger()),
  }),
);
export const securityEventsSchema = v.array(
  checkedObject({
    id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    kind: v.picklist([
      "login",
      "passkey_added",
      "passkey_revoked",
      "device_approved",
      "device_revoked",
      "recovery",
      "recovery_changed",
    ]),
    createdAt: v.pipe(v.number(), v.safeInteger()),
  }),
);
