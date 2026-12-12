import * as v from "valibot";
import { api, ApiError, isApiErrorCode } from "@veylo/api-client";
import { decryptAttachment, type Unlocked } from "@veylo/crypto";
import { attachmentSchema, type Attachment } from "@veylo/shared";

export async function findRegisteredAttachment(id: string) {
  try {
    return await api.v1.files.get(id);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
}

async function matchesCurrentAttachment(
  keys: Unlocked,
  pending: Attachment,
  stored: Attachment,
  version: number,
) {
  if (
    stored.id !== pending.id ||
    stored.vaultId !== pending.vaultId ||
    stored.keyVersion !== version
  ) {
    return false;
  }
  const left = await decryptAttachment(keys, pending);
  try {
    const right = await decryptAttachment(keys, stored);
    try {
      return left.length === right.length && left.every((byte, index) => byte === right[index]);
    } finally {
      right.fill(0);
    }
  } finally {
    left.fill(0);
  }
}

export async function recoverRegisteredAttachment(
  keys: Unlocked,
  { id, asset }: { id: string; asset: Attachment },
  version: number,
) {
  if (asset.id !== id || asset.keyVersion > version) {
    throw new Error("添付データの差し替えを検出しました");
  }
  const stored = await findRegisteredAttachment(id);
  if (!stored) return;
  // A historical upload can only be acknowledged verbatim. Another device may have
  // re-encrypted the same file with a fresh file key in the current generation.
  if (
    stored.keyVersion === asset.keyVersion &&
    JSON.stringify(stored) === JSON.stringify(v.parse(attachmentSchema, asset))
  ) {
    return stored;
  }
  if (await matchesCurrentAttachment(keys, asset, stored, version)) return stored;
  throw new Error("添付データの差し替えを検出しました");
}

export async function putPendingAttachment(keys: Unlocked, asset: Attachment) {
  try {
    await api.v1.files.put(asset.id, asset);
    return asset;
  } catch (error) {
    if (!isApiErrorCode(error, "IMMUTABLE_FILE", 409)) throw error;
    const stored = await findRegisteredAttachment(asset.id);
    if (!stored || !(await matchesCurrentAttachment(keys, asset, stored, asset.keyVersion))) {
      throw error;
    }
    return stored;
  }
}
