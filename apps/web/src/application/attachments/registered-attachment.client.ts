import * as v from "valibot";
import { api, ApiError } from "@veylo/api-client";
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
