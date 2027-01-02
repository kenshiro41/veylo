import * as v from "valibot";
import { keyBundleSchema } from "./key-bundle";
import { checkedObject } from "./validation";

export const keyResponseSchema = checkedObject({
  bundle: keyBundleSchema,
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
  minimumSuite: v.optional(v.union([v.literal(1), v.literal(2)])),
  recoverySuite: v.optional(v.union([v.literal(1), v.literal(2)])),
});
export type KeyResponse = v.InferOutput<typeof keyResponseSchema>;
export const keyVersionSchema = checkedObject({
  version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
});
export type KeyVersion = v.InferOutput<typeof keyVersionSchema>;
