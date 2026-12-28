import { decodeItemPayload, encodeItemPayload } from "./payload";
import { aes, encode, open, random, seal } from "./primitives";

const context = (id: string) => `veylo:share:v1:${id}`;

export async function encryptShare(snapshot: unknown) {
  const id = crypto.randomUUID();
  const bytes = encodeItemPayload(snapshot);
  const key = random();
  try {
    const envelope = await seal(await aes(key), bytes, context(id));
    return { id, envelope, fragment: encode(key) };
  } finally {
    bytes.fill(0);
    key.fill(0);
  }
}

export async function decryptShare(id: string, fragment: string, envelope: unknown) {
  if (!/^[\w-]{43}$/.test(fragment)) throw new Error("共有鍵が不正です");
  const bytes = await open(await aes(fragment), envelope, context(id));
  try {
    return decodeItemPayload(bytes);
  } finally {
    bytes.fill(0);
  }
}
