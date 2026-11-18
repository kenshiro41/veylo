import { z } from "zod";
const credential = z
  .object({
    id: z.string(),
    type: z.literal("public-key"),
    transports: z
      .array(z.enum(["ble", "cable", "hybrid", "internal", "nfc", "smart-card", "usb"]))
      .optional(),
  })
  .passthrough();
export const authenticationOptionsSchema = z
  .object({
    challenge: z.string().min(1),
    rpId: z.string().optional(),
    timeout: z.number().optional(),
    allowCredentials: z.array(credential).optional(),
    userVerification: z.enum(["required", "preferred", "discouraged"]).optional(),
  })
  .passthrough();
export const registrationOptionsSchema = z
  .object({
    challenge: z.string().min(1),
    rp: z.object({ name: z.string(), id: z.string().optional() }).passthrough(),
    user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }).passthrough(),
    pubKeyCredParams: z.array(z.object({ type: z.literal("public-key"), alg: z.number() })),
    timeout: z.number().optional(),
    excludeCredentials: z.array(credential).optional(),
    authenticatorSelection: z
      .object({
        authenticatorAttachment: z.enum(["platform", "cross-platform"]).optional(),
        residentKey: z.enum(["required", "preferred", "discouraged"]).optional(),
        requireResidentKey: z.boolean().optional(),
        userVerification: z.enum(["required", "preferred", "discouraged"]).optional(),
      })
      .passthrough()
      .optional(),
    attestation: z.enum(["none", "indirect", "direct", "enterprise"]).optional(),
  })
  .passthrough();
