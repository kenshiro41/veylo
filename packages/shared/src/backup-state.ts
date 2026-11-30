import * as v from "valibot";
import { idSchema } from "./primitives";
import { checkedObject } from "./validation";

export const pendingBackupPagesSchema = v.optional(
  v.pipe(
    v.array(
      checkedObject({
        id: idSchema,
        baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
      }),
    ),
    v.maxLength(10000),
  ),
);
