import * as v from "valibot";
import { b64, pageAwarenessEnvelopeSchema, type Envelope } from "@veylo/shared";
import { checkedObject } from "@veylo/shared/validation";
import {
  decode,
  decoder,
  encode,
  encoder,
  itemKey,
  openEnvelope,
  seal,
  type Unlocked,
} from "./primitives";

export const MAX_AWARENESS_UPDATE_BYTES = 6_144;

export interface PageAwarenessContext {
  vaultId: string;
  pageId: string;
  senderId: string;
  keyVersion: number;
}

export interface PageAwarenessPayload {
  update: Uint8Array;
  requestState?: boolean;
}

const pageAwarenessPayloadSchema = checkedObject({
  v: v.literal(1),
  update: v.pipe(b64, v.maxLength(8_192)),
  requestState: v.optional(v.boolean()),
});

const pageAwarenessAAD = (context: PageAwarenessContext) =>
  JSON.stringify([
    "veylo",
    1,
    "page-awareness",
    context.vaultId,
    context.pageId,
    context.senderId,
    context.keyVersion,
  ]);

function assertUpdateSize(update: Uint8Array) {
  if (update.byteLength === 0 || update.byteLength > MAX_AWARENESS_UPDATE_BYTES) {
    throw new Error("プレゼンス情報のサイズが不正です");
  }
}

export async function encryptPageAwareness(
  keys: Unlocked,
  context: PageAwarenessContext,
  payload: PageAwarenessPayload,
): Promise<Envelope> {
  assertUpdateSize(payload.update);
  const key = itemKey(keys, { vaultId: context.vaultId, keyVersion: context.keyVersion });
  const body = {
    v: 1 as const,
    update: encode(payload.update),
    ...(payload.requestState ? { requestState: true } : {}),
  };
  const bytes = encoder.encode(JSON.stringify(body));
  try {
    return await seal(key, bytes, pageAwarenessAAD(context));
  } finally {
    bytes.fill(0);
  }
}

export async function decryptPageAwareness(
  keys: Unlocked,
  context: PageAwarenessContext & { expectedKeyVersion: number },
  envelope: unknown,
): Promise<{ update: Uint8Array; requestState: boolean }> {
  const parsedEnvelope = v.parse(pageAwarenessEnvelopeSchema, envelope);
  if (context.keyVersion !== context.expectedKeyVersion) {
    throw new Error("旧世代のプレゼンス情報は復号できません");
  }
  const key = itemKey(keys, {
    vaultId: context.vaultId,
    keyVersion: context.expectedKeyVersion,
  });
  const bytes = await openEnvelope(key, parsedEnvelope, pageAwarenessAAD(context));
  try {
    const parsed = v.parse(pageAwarenessPayloadSchema, JSON.parse(decoder.decode(bytes)));
    const update = decode(parsed.update);
    assertUpdateSize(update);
    return { update, requestState: parsed.requestState === true };
  } finally {
    bytes.fill(0);
  }
}
