import * as v from "valibot";
import { checkedObject } from "./validation";

export const DEFAULT_ACCOUNT_DISPLAY_NAME = "Veylo アカウント";
export const MAX_ACCOUNT_DISPLAY_NAME_LENGTH = 64;

const forbiddenDisplayNamePattern = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const hasForbiddenDisplayNameChar = (value: string) => forbiddenDisplayNamePattern.test(value);

export const accountDisplayNameSchema = v.pipe(
  v.string(),
  v.check((value) => !hasForbiddenDisplayNameChar(value), "ユーザー名に制御文字は使用できません"),
  v.trim(),
  v.minLength(1, "ユーザー名を入力してください"),
  v.maxLength(MAX_ACCOUNT_DISPLAY_NAME_LENGTH, "ユーザー名は64文字以内にしてください"),
);

export const idSchema = v.pipe(
  v.string(),
  v.regex(
    /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff)$/,
  ),
);

export const b64 = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(8_000_000),
  v.regex(/^[A-Za-z0-9_-]+$/),
);

export const envelopeSchema = checkedObject({
  v: v.literal(1),
  iv: v.pipe(b64, v.length(16)),
  data: b64,
});
export type Envelope = v.InferOutput<typeof envelopeSchema>;

export const credentialIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1366),
  v.regex(/^[A-Za-z0-9_-]+$/),
);
