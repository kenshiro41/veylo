import { checkedObject } from "./validation";
import * as vb from "valibot";

export const idSchema = vb.pipe(vb.string(), vb.regex(/^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/));

export const b64 = vb.pipe(vb.string(), vb.minLength(1), vb.maxLength(8_000_000), vb.regex(/^[A-Za-z0-9_-]+$/));

export const envelopeSchema = checkedObject({
  v: vb.literal(1),
  iv: vb.pipe(b64, vb.length(16)),
  data: b64,
});
export type Envelope = vb.InferOutput<typeof envelopeSchema>;

export const credentialIdSchema = vb.pipe(vb.string(), vb.minLength(1), vb.maxLength(1366), vb.regex(/^[A-Za-z0-9_-]+$/));
