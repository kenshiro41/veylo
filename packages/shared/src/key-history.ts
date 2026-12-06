import * as v from "valibot";
import { b64, envelopeSchema, idSchema } from "./primitives";
import { checkedObject } from "./validation";

// A legacy personal vault has at most 100 retired VMKs plus its current VMK.
export const MAX_LEGACY_KEYS = 101;
const generation = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
export const keyHistoryDigestSchema = v.pipe(b64, v.length(43));
export const keyHistoryGenerationParamSchema = v.pipe(
  v.string(),
  v.regex(/^\d{1,16}$/),
  v.transform(Number),
  v.safeInteger(),
  v.minValue(2),
);

const keyHistoryHeadSchema = checkedObject({
  keyVersion: v.pipe(generation, v.minValue(2)),
  digest: keyHistoryDigestSchema,
});
export type KeyHistoryHead = v.InferOutput<typeof keyHistoryHeadSchema>;

export const keyHistorySegmentSchema = v.pipe(
  checkedObject({
    v: v.literal(1),
    kind: v.picklist(["personal", "workspace"]),
    vaultId: idSchema,
    head: keyHistoryHeadSchema,
    previous: v.nullable(keyHistoryHeadSchema),
    keyVersions: v.pipe(v.array(generation), v.minLength(1), v.maxLength(MAX_LEGACY_KEYS)),
    envelope: checkedObject({
      ...envelopeSchema.pipe[1].entries,
      data: v.pipe(b64, v.maxLength(Math.ceil(((MAX_LEGACY_KEYS * 32 + 16) * 4) / 3))),
    }),
  }),
  v.check(({ head, previous, keyVersions, envelope }) => {
    const retired = head.keyVersion - 1;
    return (
      keyVersions.at(-1) === retired &&
      keyVersions.every((version, index) => index === 0 || version > keyVersions[index - 1]) &&
      (!previous || (previous.keyVersion === retired && keyVersions.length === 1)) &&
      envelope.data.length === Math.ceil(((keyVersions.length * 32 + 16) * 4) / 3)
    );
  }),
  v.check(
    ({ kind, previous, keyVersions }) =>
      kind !== "workspace" ||
      previous !== null ||
      keyVersions.every((version, i) => version === i + 1),
  ),
);
export type KeyHistorySegment = v.InferOutput<typeof keyHistorySegmentSchema>;

export const KEY_HISTORY_PAGE_SIZE = 32;
export const REGISTER_HISTORY_SEGMENT_LIMIT = 4_096;
export const REGISTER_HISTORY_BYTE_LIMIT = 1_800_000;
export const keyHistoryPageSchema = v.pipe(
  v.array(keyHistorySegmentSchema),
  v.maxLength(KEY_HISTORY_PAGE_SIZE),
);
