import { type VaultRuntime, db, assertWorkspaceWritable } from "./vault-state.client";
import { type VaultActions } from "./vault-actions.client";
import { requireValue } from "@veylo/shared";
import { encryptAttachment, decryptAttachment } from "@veylo/crypto";
import { type Item } from "@veylo/core";
import { api } from "@veylo/api-client";
export class VaultAttachments {
  constructor(
    private runtime: VaultRuntime,
    private actions: () => VaultActions,
  ) {}
  uploadAttachment = async (file: File, _item?: Pick<Item, "id">) => {
    assertWorkspaceWritable();
    const epoch = this.runtime.generation;
    const vault = requireValue(this.actions().notesVault());
    const key = requireValue(this.runtime.keys.get(vault.id));
    const bytes = new Uint8Array(await file.arrayBuffer());
    let asset;
    try {
      asset = await encryptAttachment(key, vault.id, vault.keyVersion, bytes);
    } finally {
      bytes.fill(0);
    }
    this.actions().assertOpenGeneration(epoch);
    assertWorkspaceWritable();
    await db.attachments.put({ id: asset.id, asset, uploaded: 0 });
    return `veylo-file:${asset.id}`;
  };
  attachmentMimeType = (bytes: Uint8Array) => {
    const png = [137, 80, 78, 71].every((byte, index) => bytes[index] === byte);
    const jpeg = [255, 216, 255].every((byte, index) => bytes[index] === byte);
    const gif = new TextDecoder().decode(bytes.subarray(0, 6)).match(/^GIF8[79]a$/);
    const webp =
      new TextDecoder().decode(bytes.subarray(0, 4)) === "RIFF" &&
      new TextDecoder().decode(bytes.subarray(8, 12)) === "WEBP";
    return png
      ? "image/png"
      : jpeg
        ? "image/jpeg"
        : gif
          ? "image/gif"
          : webp
            ? "image/webp"
            : "application/octet-stream";
  };
  attachmentUrl = async (value: string) => {
    const epoch = this.runtime.generation;
    if (!/^veylo-file:[0-9a-f-]{36}$/.test(value))
      throw new Error("外部ファイルの自動読み込みは無効です");
    const asset = await this.loadAttachment(value.slice("veylo-file:".length));
    const bytes = await decryptAttachment(this.runtime.keys, asset);
    try {
      this.actions().assertOpenGeneration(epoch);
      const type = this.attachmentMimeType(bytes);
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      this.runtime.attachmentUrls.add(url);
      return url;
    } finally {
      bytes.fill(0);
    }
  };
  loadAttachment = async (id: string) => {
    let asset = (await db.attachments.get(id))?.asset;
    if (!asset) {
      asset = await api.v1.files.get(id);
      if (asset.id !== id) throw new Error("添付IDが不正です");
      await db.attachments.put({ id, asset, uploaded: 1 });
    }
    return asset;
  };
}
