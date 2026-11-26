import { checkedObject, checkedLooseObject } from "./validation";
import * as vb from "valibot";
const credential = checkedLooseObject({
    id: vb.string(),
    type: vb.literal("public-key"),
    transports: vb.optional(vb.array(vb.picklist(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]))),
  });
export const authenticationOptionsSchema = checkedLooseObject({
    challenge: vb.pipe(vb.string(), vb.minLength(1)),
    rpId: vb.optional(vb.string()),
    timeout: vb.optional(vb.pipe(vb.number(), vb.finite())),
    allowCredentials: vb.optional(vb.array(credential)),
    userVerification: vb.optional(vb.picklist(["required", "preferred", "discouraged"])),
  });
export const registrationOptionsSchema = checkedLooseObject({
    challenge: vb.pipe(vb.string(), vb.minLength(1)),
    rp: checkedLooseObject({ name: vb.string(), id: vb.optional(vb.string()) }),
    user: checkedLooseObject({ id: vb.string(), name: vb.string(), displayName: vb.string() }),
    pubKeyCredParams: vb.array(checkedObject({ type: vb.literal("public-key"), alg: vb.pipe(vb.number(), vb.finite()) })),
    timeout: vb.optional(vb.pipe(vb.number(), vb.finite())),
    excludeCredentials: vb.optional(vb.array(credential)),
    authenticatorSelection: vb.optional(checkedLooseObject({
        authenticatorAttachment: vb.optional(vb.picklist(["platform", "cross-platform"])),
        residentKey: vb.optional(vb.picklist(["required", "preferred", "discouraged"])),
        requireResidentKey: vb.optional(vb.boolean()),
        userVerification: vb.optional(vb.picklist(["required", "preferred", "discouraged"])),
      })),
    attestation: vb.optional(vb.picklist(["none", "indirect", "direct", "enterprise"])),
  });
