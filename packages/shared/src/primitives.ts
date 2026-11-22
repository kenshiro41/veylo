import { z } from "zod";

export const idSchema = z.uuid();

export const b64 = z
  .string()
  .min(1)
  .max(8_000_000)
  .regex(/^[A-Za-z0-9_-]+$/);

export const envelopeSchema = z.object({
  v: z.literal(1),
  iv: b64.length(16),
  data: b64,
});
export type Envelope = z.infer<typeof envelopeSchema>;

export const credentialIdSchema = z
  .string()
  .min(1)
  .max(1366)
  .regex(/^[A-Za-z0-9_-]+$/);
