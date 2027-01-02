import * as v from "valibot";
import { checkedObject } from "./validation";

export const DEFAULT_ACCOUNT_DISPLAY_NAME = "Veylo アカウント";
export const DEFAULT_MEMBER_DISPLAY_NAME = "名称未設定";
export const MAX_ACCOUNT_DISPLAY_NAME_LENGTH = 64;
const AVATAR_MIME_TYPES = ["image/webp", "image/png", "image/jpeg"] as const;
export const avatarMimeTypeSchema = v.picklist(AVATAR_MIME_TYPES);
export type AvatarMimeType = v.InferOutput<typeof avatarMimeTypeSchema>;
export const MAX_AVATAR_BYTES = 128 * 1024;
export const MAX_AVATAR_INPUT_BYTES = 5 * 1024 * 1024;
// 128 KiB + 16-byte AES-GCM tag = 131,088 bytes -> 174,784 base64url chars.
const MAX_AVATAR_CIPHERTEXT_LENGTH = 175_000;
const MIN_CIPHERTEXT_LENGTH = 23;
// 64 UTF-16 code units -> max 192 UTF-8 bytes (or 256 bytes for 64x4-byte upper bound)
// + 16-byte AES-GCM tag -> max 272 bytes -> 363 base64url chars (364 upper bound).
// Min 1 UTF-8 byte + 16-byte AES-GCM tag = 17 bytes -> 23 base64url chars.
const MIN_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH = MIN_CIPHERTEXT_LENGTH;
export const MAX_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH = 364;
const MAX_ACCOUNT_AVATAR_REF_CIPHERTEXT_LENGTH = 512;
const MAX_WORKSPACE_PROFILE_CIPHERTEXT_LENGTH = 1024;

const forbiddenDisplayNamePattern = /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const hasForbiddenDisplayNameChar = (value: string) => forbiddenDisplayNamePattern.test(value);

export const accountDisplayNameSchema = v.pipe(
  v.string(),
  v.check(
    (value) => !hasForbiddenDisplayNameChar(value),
    "アカウント表示名に制御文字は使用できません",
  ),
  v.trim(),
  v.minLength(1, "アカウント表示名を入力してください"),
  v.maxLength(MAX_ACCOUNT_DISPLAY_NAME_LENGTH, "アカウント表示名は64文字以内にしてください"),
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

const envelopeBaseEntries = {
  v: v.literal(1),
  iv: v.pipe(b64, v.length(16)),
};

export const envelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: b64,
});
export type Envelope = v.InferOutput<typeof envelopeSchema>;

export const accountDisplayNameEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: v.pipe(
    b64,
    v.minLength(MIN_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH),
    v.maxLength(MAX_ACCOUNT_DISPLAY_NAME_CIPHERTEXT_LENGTH),
  ),
});

export const accountAvatarRefEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: v.pipe(
    b64,
    v.minLength(MIN_CIPHERTEXT_LENGTH),
    v.maxLength(MAX_ACCOUNT_AVATAR_REF_CIPHERTEXT_LENGTH),
  ),
});

export const workspaceProfileEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: v.pipe(
    b64,
    v.minLength(MIN_CIPHERTEXT_LENGTH),
    v.maxLength(MAX_WORKSPACE_PROFILE_CIPHERTEXT_LENGTH),
  ),
});

const MAX_PAGE_AWARENESS_CIPHERTEXT_LENGTH = 16_384;

export const pageAwarenessEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: v.pipe(
    b64,
    v.minLength(MIN_CIPHERTEXT_LENGTH),
    v.maxLength(MAX_PAGE_AWARENESS_CIPHERTEXT_LENGTH),
  ),
});

export const avatarContentEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  data: v.pipe(b64, v.minLength(MIN_CIPHERTEXT_LENGTH), v.maxLength(MAX_AVATAR_CIPHERTEXT_LENGTH)),
});

export const wrappedKeyEnvelopeSchema = checkedObject({
  ...envelopeBaseEntries,
  // 32-byte AES-256 key + 16-byte GCM tag = 48 bytes = 64 base64url chars.
  data: v.pipe(b64, v.length(64)),
});

export const credentialIdSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(1366),
  v.regex(/^[A-Za-z0-9_-]+$/),
);
