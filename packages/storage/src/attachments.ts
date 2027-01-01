import * as v from "valibot";
import { idSchema, recordSchema } from "@veylo/shared";

export type AttachmentQuarantineReason = "unauthenticated" | "foreign-vault" | "corrupt";

export interface QuarantinedAttachment {
  id: string;
  asset: unknown;
  reason: AttachmentQuarantineReason;
  quarantinedAt: number;
}

export const attachmentFloorKey = (vaultId: string) => `attachmentFloor:${vaultId}`;
export const QUARANTINED_ATTACHMENT_PREFIX = "quarantine-attachment:";

function parseQuarantineReason(value: unknown): AttachmentQuarantineReason {
  if (value === "unauthenticated" || value === "foreign-vault" || value === "corrupt") return value;
  throw new Error("隔離された添付の理由が不正です");
}

export function parseQuarantinedAttachment(value: unknown): QuarantinedAttachment {
  const entry = v.parse(recordSchema, value);
  const id = v.parse(idSchema, entry.id);
  const reason = parseQuarantineReason(entry.reason);
  const quarantinedAt = entry.quarantinedAt;
  if (typeof quarantinedAt !== "number" || !Number.isInteger(quarantinedAt) || quarantinedAt < 0) {
    throw new Error("隔離された添付の日時が不正です");
  }
  return { id, asset: entry.asset, reason, quarantinedAt };
}
