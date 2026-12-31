import { Inflate, deflateSync } from "fflate";
import { encryptedItemSchema } from "@veylo/shared";
import { decoder, encoder } from "./primitives";

const COMPRESSION_MARKER = 0x00;
const DEFLATE_FORMAT = 0x01;
const maxContentLength =
  encryptedItemSchema.pipe[1].entries.content.pipe[1].entries.data.pipe[1].requirement;
const MIN_COMPRESS_BYTES = 256;
export const MAX_ITEM_PLAINTEXT_BYTES = 4 * 1024 * 1024;

function clearChunks(chunks: Uint8Array[]) {
  for (const chunk of chunks) chunk.fill(0);
}

function mergeChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export function compressBytes(bytes: Uint8Array): Uint8Array {
  return deflateSync(bytes, { level: 6 });
}

export function decompressBytes(
  compressed: Uint8Array,
  maxBytes = MAX_ITEM_PLAINTEXT_BYTES,
): Uint8Array {
  if (compressed.byteLength === 0) throw new SyntaxError("圧縮データが空です");
  const chunks: Uint8Array[] = [];
  const state = { total: 0, done: false };
  const stream = new Inflate((chunk, final) => {
    state.total += chunk.byteLength;
    if (state.total > maxBytes) throw new SyntaxError("展開後のデータサイズが上限を超えています");
    chunks.push(chunk);
    if (final) state.done = true;
  });
  try {
    stream.push(compressed, true);
  } catch (error) {
    clearChunks(chunks);
    if (error instanceof SyntaxError) throw error;
    throw new SyntaxError("圧縮データの展開に失敗しました", { cause: error });
  }
  if (!state.done) {
    clearChunks(chunks);
    throw new SyntaxError("圧縮データが途中で終了しています");
  }
  try {
    return mergeChunks(chunks, state.total);
  } finally {
    clearChunks(chunks);
  }
}

export function encodeItemPayload(value: unknown): Uint8Array {
  const json = encoder.encode(JSON.stringify(value));
  if (json.byteLength > MAX_ITEM_PLAINTEXT_BYTES) {
    json.fill(0);
    throw new Error("ページが大きすぎます。複数のページに分けてください。");
  }
  if (json.byteLength < MIN_COMPRESS_BYTES) return json;
  let compressed: Uint8Array = deflateSync(json, { level: 3 });
  // Retry at the original level if framing and the AES-GCM tag would exceed the wire limit.
  if (compressed.length + 2 + 16 > (maxContentLength * 3) / 4) {
    compressed.fill(0);
    compressed = compressBytes(json);
  }
  if (compressed.byteLength + 2 >= json.byteLength) {
    compressed.fill(0);
    return json;
  }
  try {
    const out = new Uint8Array(2 + compressed.byteLength);
    out[0] = COMPRESSION_MARKER;
    out[1] = DEFLATE_FORMAT;
    out.set(compressed, 2);
    return out;
  } finally {
    json.fill(0);
    compressed.fill(0);
  }
}

export function decodeItemPayload(plaintext: Uint8Array): unknown {
  if (plaintext.byteLength > MAX_ITEM_PLAINTEXT_BYTES) {
    throw new SyntaxError("復号データが上限を超えています");
  }
  if (plaintext.byteLength >= 1 && plaintext[0] === COMPRESSION_MARKER) {
    if (plaintext.byteLength < 3 || plaintext[1] !== DEFLATE_FORMAT) {
      throw new SyntaxError("サポートされていない暗号化ペイロード形式です");
    }
    const inflated = decompressBytes(plaintext.subarray(2), MAX_ITEM_PLAINTEXT_BYTES);
    try {
      const parsed: unknown = JSON.parse(decoder.decode(inflated));
      return parsed;
    } finally {
      inflated.fill(0);
    }
  }
  const parsed: unknown = JSON.parse(decoder.decode(plaintext));
  return parsed;
}
