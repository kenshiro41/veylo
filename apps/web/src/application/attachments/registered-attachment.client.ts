import * as v from "valibot";
import { api, ApiError, isApiErrorCode } from "@veylo/api-client";
import { decryptAttachment, type Unlocked } from "@veylo/crypto";
import { attachmentSchema, type Attachment } from "@veylo/shared";

export async function findRegisteredAttachment(id: string, expected?: Attachment) {
  try {
    const asset = await api.v1.files.get(id);
    if (expected && JSON.stringify(asset) !== JSON.stringify(v.parse(attachmentSchema, expected))) {
      throw new Error("添付データの差し替えを検出しました");
    }
    return asset;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error;
  }
}

async function sameAttachmentContent(keys: Unlocked, pending: Attachment, stored: Attachment) {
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

export async function putPendingAttachment(keys: Unlocked, asset: Attachment) {
  try {
    await api.v1.files.put(asset.id, asset);
    return asset;
  } catch (error) {
    if (!isApiErrorCode(error, "IMMUTABLE_FILE", 409)) throw error;
    const stored = await findRegisteredAttachment(asset.id);
    if (
      !stored ||
      stored.id !== asset.id ||
      stored.vaultId !== asset.vaultId ||
      stored.keyVersion !== asset.keyVersion ||
      !(await sameAttachmentContent(keys, asset, stored))
    ) {
      throw error;
    }
    return stored;
  }
}
