import { checkedObject, checkedLooseObject } from "./validation";
import * as v from "valibot";
const credential = checkedLooseObject({
    id: v.string(),
    type: v.literal("public-key"),
    transports: v.optional(v.array(v.picklist(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]))),
  });
export const authenticationOptionsSchema = checkedLooseObject({
    challenge: v.pipe(v.string(), v.minLength(1)),
    rpId: v.optional(v.string()),
    timeout: v.optional(v.pipe(v.number(), v.finite())),
    allowCredentials: v.optional(v.array(credential)),
    userVerification: v.optional(v.picklist(["required", "preferred", "discouraged"])),
  });
export const registrationOptionsSchema = checkedLooseObject({
    challenge: v.pipe(v.string(), v.minLength(1)),
    rp: checkedLooseObject({ name: v.string(), id: v.optional(v.string()) }),
    user: checkedLooseObject({ id: v.string(), name: v.string(), displayName: v.string() }),
    pubKeyCredParams: v.array(checkedObject({ type: v.literal("public-key"), alg: v.pipe(v.number(), v.finite()) })),
    timeout: v.optional(v.pipe(v.number(), v.finite())),
    excludeCredentials: v.optional(v.array(credential)),
    authenticatorSelection: v.optional(checkedLooseObject({
        authenticatorAttachment: v.optional(v.picklist(["platform", "cross-platform"])),
        residentKey: v.optional(v.picklist(["required", "preferred", "discouraged"])),
        requireResidentKey: v.optional(v.boolean()),
        userVerification: v.optional(v.picklist(["required", "preferred", "discouraged"])),
      })),
    attestation: v.optional(v.picklist(["none", "indirect", "direct", "enterprise"])),
  });
