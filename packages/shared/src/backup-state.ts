import * as v from "valibot";
import { type encryptedItemSchema } from "./index";
import { idSchema } from "./primitives";
import { checkedObject } from "./validation";

export const pendingBackupPagesSchema = (item: typeof encryptedItemSchema) =>
  v.optional(
    v.pipe(
      v.array(
        checkedObject({
          id: idSchema,
          baseVersion: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
          initialBaseVersion: v.optional(
            v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
          ),
          draftKeyVersion: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
          confirmed: v.optional(
            checkedObject({
              item,
              version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
            }),
          ),
        }),
      ),
      v.maxLength(10000),
    ),
  );

export const confirmedBackupVersionsSchema = v.optional(
  v.pipe(
    v.array(
      checkedObject({
        id: idSchema,
        version: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
      }),
    ),
    v.maxLength(10000),
  ),
);
