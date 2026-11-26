import * as vb from "valibot";
import { decryptAttachment, type Unlocked } from "@veylo/crypto";
import { attachmentSchema, type Attachment } from "@veylo/shared";
import { type AttachmentQuarantineReason } from "@veylo/storage";

export type AttachmentFailureKind =
  | "corrupt"
  | "foreign-vault"
  | "wrong-workspace"
  | "key-unavailable"
  | "unauthenticated";

export type AttachmentVerification =
  | { ok: true; asset: Attachment; bytes: Uint8Array<ArrayBuffer> }
  | { ok: false; kind: AttachmentFailureKind; error: Error };

export function isQuarantinableAttachmentFailure(
  kind: AttachmentFailureKind,
): kind is AttachmentQuarantineReason {
  return kind === "unauthenticated" || kind === "foreign-vault" || kind === "corrupt";
}

export function hasAttachmentKey(
  keys: Unlocked,
  asset: Pick<Attachment, "vaultId" | "keyVersion">,
) {
  return Boolean(
    keys.get(`${asset.vaultId}:${asset.keyVersion}`) ??
    (asset.keyVersion === 1 ? keys.get(asset.vaultId) : undefined),
  );
}

async function decryptVerifiedAttachment(
  keys: Unlocked,
  asset: Attachment,
): Promise<AttachmentVerification> {
  try {
    const bytes = await decryptAttachment(keys, asset);
    return { ok: true, asset, bytes };
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError") {
      return {
        ok: false,
        kind: "unauthenticated",
        error: new Error("添付ファイルの認証に失敗しました"),
      };
    }
    return {
      ok: false,
      kind: "corrupt",
      error: error instanceof Error ? error : new Error("添付ファイルの復号に失敗しました"),
    };
  }
}

export async function verifyAttachment(
  id: string,
  rawAsset: unknown,
  context: {
    keys: Unlocked;
    knownVaults: ReadonlySet<string>;
    expectedVaultId?: string;
  },
): Promise<AttachmentVerification> {
  const parsed = vb.safeParse(attachmentSchema, rawAsset);
  if (!parsed.success)
    return { ok: false, kind: "corrupt", error: new Error("添付形式が不正です") };
  const asset = parsed.output;
  if (asset.id !== id) return { ok: false, kind: "corrupt", error: new Error("添付IDが不正です") };
  if (!context.knownVaults.has(asset.vaultId))
    return {
      ok: false,
      kind: "foreign-vault",
      error: new Error("添付ファイルの保管庫が一致しません"),
    };
  if (context.expectedVaultId && asset.vaultId !== context.expectedVaultId)
    return {
      ok: false,
      kind: "wrong-workspace",
      error: new Error("別のワークスペースの添付ファイルです"),
    };
  if (!hasAttachmentKey(context.keys, asset))
    return {
      ok: false,
      kind: "key-unavailable",
      error: new Error("鍵の更新が必要です。同期後に保管庫を解除してください。"),
    };
  return decryptVerifiedAttachment(context.keys, asset);
}
