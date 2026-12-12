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

async function matchesAttachmentContents(
  keys: Unlocked,
  pending: Attachment,
  stored: Attachment,
) {
  if (stored.id !== pending.id || stored.vaultId !== pending.vaultId) {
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
  // A historical upload can only be acknowledged verbatim in its original generation.
  // Another device may have registered the same file in any later authorized generation.
  if (
    stored.keyVersion === asset.keyVersion &&
    JSON.stringify(stored) === JSON.stringify(v.parse(attachmentSchema, asset))
  ) {
    return stored;
  }
  if (
    stored.keyVersion <= version &&
    (stored.keyVersion > asset.keyVersion || stored.keyVersion === version) &&
    (await matchesAttachmentContents(keys, asset, stored))
  ) {
    return stored;
  }
  throw new Error("添付データの差し替えを検出しました");
}

export async function putPendingAttachment(keys: Unlocked, asset: Attachment) {
  try {
    await api.v1.files.put(asset.id, asset);
    return asset;
  } catch (error) {
    if (!isApiErrorCode(error, "IMMUTABLE_FILE", 409)) throw error;
    const stored = await findRegisteredAttachment(asset.id);
    if (
      !stored ||
      stored.keyVersion !== asset.keyVersion ||
      !(await matchesAttachmentContents(keys, asset, stored))
    ) {
      throw error;
    }
    return stored;
  }
}
