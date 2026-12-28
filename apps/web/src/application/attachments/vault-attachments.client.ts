import {
  isVeyloFileUrl,
  sniffAttachmentHeader,
  type SniffedAttachmentFormat,
} from "@/application/attachments/attachment-file";
import {
  isQuarantinableAttachmentFailure,
  verifyAttachment,
} from "@/application/attachments/attachment-validation.client";
import { type PageDocument } from "@/application/pages/page-crdt.client";
import { type VaultAttachmentsDependencies } from "@/application/vault-dependencies.client";
import {
  type VaultRuntime,
  useVault,
  assertWorkspaceWritable,
} from "@/application/vault-state.client";
import { api } from "@veylo/api-client";
import { type Item } from "@veylo/core";
import { encode, encryptAttachment } from "@veylo/crypto";
import { requireValue } from "@veylo/shared";
import { type LocalStore } from "@veylo/storage";

export type UploadAttachmentOptions = {
  signal?: AbortSignal;
  onStage?: (stage: "reading" | "encrypting" | "saving") => void;
};

export type AttachmentInspection = {
  id: string;
  size: number;
  synced: boolean;
  format: SniffedAttachmentFormat;
  downloadUrl: string;
};

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new DOMException("添付をキャンセルしました", "AbortError");
  }
}

export class VaultAttachments {
  constructor(
    private runtime: VaultRuntime,
    private actions: VaultAttachmentsDependencies,
  ) {}
  uploadAttachment = async (
    file: File,
    target?: Pick<Item, "id"> | PageDocument,
    options?: UploadAttachmentOptions,
  ) => {
    assertWorkspaceWritable();
    throwIfAborted(options?.signal);
    const store = this.runtime.requireStore();
    const accountEpoch = this.runtime.accountGeneration;
    const epoch = this.runtime.generation;
    const lockEpoch = this.runtime.lockGeneration;
    const vault = requireValue(this.actions.scope.notesVault());
    const key = requireValue(this.runtime.keys.get(vault.id));
    options?.onStage?.("reading");
    const bytes = new Uint8Array(await file.arrayBuffer());
    let asset;
    try {
      throwIfAborted(options?.signal);
      options?.onStage?.("encrypting");
      asset = await encryptAttachment(key, vault.id, vault.keyVersion, bytes);
    } finally {
      bytes.fill(0);
    }
    const assertCurrent = () => {
      this.actions.transition.assertNotLocked(lockEpoch);
      this.actions.transition.assertOpenGeneration(epoch);
      const current = this.actions.scope.notesVault();
      if (
        accountEpoch !== this.runtime.accountGeneration ||
        current?.id !== vault.id ||
        current.keyVersion !== vault.keyVersion
      ) {
        throw new Error("保管庫が変更されました。添付をやり直してください");
      }
      assertWorkspaceWritable();
      if (
        target &&
        "doc" in target &&
        (target.doc.isDestroyed || useVault.getState().selected !== target.id)
      ) {
        throw new Error("対象のページが変更されました");
      }
    };
    throwIfAborted(options?.signal);
    assertCurrent();
    options?.onStage?.("saving");
    await store.attachments.put({ id: asset.id, asset, uploaded: 0 });
    if (
      this.actions.transition.isOpenGeneration(epoch) &&
      accountEpoch === this.runtime.accountGeneration
    ) {
      useVault.setState({ pending: await this.actions.scope.pendingCount() });
    }
    assertCurrent();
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
  private knownVaults = async () => {
    const state = useVault.getState();
    const cached = await this.actions.workspaces.cachedWorkspaces();
    return new Set([
      ...(state.bundle?.vaults.map((v) => v.id) ?? []),
      ...state.workspaces.map((w) => w.id),
      ...cached.filter((w) => w.access).map((w) => w.id),
    ]);
  };
  private verifyCachedAttachment = async (
    id: string,
    context: {
      store: LocalStore;
      keys: VaultRuntime["keys"];
      knownVaults: ReadonlySet<string>;
      expectedVaultId?: string;
    },
    epoch: number,
  ) => {
    const cached = await context.store.attachments.get(id);
    this.actions.transition.assertOpenGeneration(epoch);
    if (!cached) return;
    const checked = await verifyAttachment(id, cached.asset, context);
    if (!this.actions.transition.isOpenGeneration(epoch)) {
      if (checked.ok) checked.bytes.fill(0);
      throw new Error("保管庫はロックされています");
    }
    if (checked.ok) return checked;
    if (cached.uploaded === 1 && isQuarantinableAttachmentFailure(checked.kind)) {
      await context.store.quarantineAttachment(id, cached.asset, checked.kind);
      this.actions.transition.assertOpenGeneration(epoch);
      return;
    }
    throw checked.error;
  };
  private fetchVerifiedAttachment = async (
    id: string,
    context: {
      store: LocalStore;
      keys: VaultRuntime["keys"];
      knownVaults: ReadonlySet<string>;
      expectedVaultId?: string;
    },
    epoch: number,
  ) => {
    const asset = await api.v1.files.get(id);
    this.actions.transition.assertOpenGeneration(epoch);
    const verified = await verifyAttachment(id, asset, context);
    if (!this.actions.transition.isOpenGeneration(epoch)) {
      if (verified.ok) verified.bytes.fill(0);
      throw new Error("保管庫はロックされています");
    }
    if (!verified.ok) throw verified.error;
    try {
      await context.store.cacheAttachment(verified.asset);
      this.actions.transition.assertOpenGeneration(epoch);
      return verified;
    } catch (error) {
      verified.bytes.fill(0);
      throw error;
    }
  };
  private loadVerifiedAttachment = async (
    id: string,
    expectedVaultId: string | undefined,
    epoch: number,
  ) => {
    const store = this.runtime.requireStore();
    const keys = this.runtime.keys;
    const knownVaults = await this.knownVaults();
    this.actions.transition.assertOpenGeneration(epoch);
    const context = { store, keys, knownVaults, expectedVaultId };
    const cached = await this.verifyCachedAttachment(id, context, epoch);
    if (cached) return cached;
    return this.fetchVerifiedAttachment(id, context, epoch);
  };
  private async readAttachment<T>(
    value: string,
    expectedVaultId: string | undefined,
    consume: (
      bytes: Uint8Array<ArrayBuffer>,
      type: string,
      id: string,
      epoch: number,
    ) => Promise<T> | T,
  ): Promise<T> {
    const epoch = this.runtime.generation;
    this.actions.transition.assertOpenGeneration(epoch);
    if (!isVeyloFileUrl(value)) {
      throw new Error("外部ファイルの自動読み込みは無効です");
    }
    const id = value.slice("veylo-file:".length);
    const { bytes } = await this.loadVerifiedAttachment(id, expectedVaultId, epoch);
    try {
      this.actions.transition.assertOpenGeneration(epoch);
      return await consume(bytes, this.attachmentMimeType(bytes), id, epoch);
    } finally {
      bytes.fill(0);
    }
  }
  snapshotAttachment = (value: string, vaultId: string) =>
    this.readAttachment(value, vaultId, (bytes, type) => ({ type, data: encode(bytes) }));
  attachmentUrl = (value: string) =>
    this.readAttachment(value, this.actions.scope.notesVault()?.id, (bytes, type) => {
      const url = URL.createObjectURL(new Blob([bytes], { type }));
      this.runtime.attachmentUrls.add(url);
      return url;
    });
  inspectAttachment = (value: string): Promise<AttachmentInspection> =>
    this.readAttachment(
      value,
      this.actions.scope.notesVault()?.id,
      async (bytes, _type, id, epoch) => {
        const store = this.runtime.requireStore();
        const row = await store.attachments.get(id);
        this.actions.transition.assertOpenGeneration(epoch);
        const format = sniffAttachmentHeader(bytes);
        const downloadUrl = URL.createObjectURL(
          new Blob([bytes], { type: "application/octet-stream" }),
        );
        this.runtime.attachmentUrls.add(downloadUrl);
        return {
          id,
          size: bytes.byteLength,
          synced: row?.uploaded === 1,
          format,
          downloadUrl,
        };
      },
    );
  attachmentPdfUrl = (value: string): Promise<string> =>
    this.readAttachment(value, this.actions.scope.notesVault()?.id, (bytes) => {
      if (sniffAttachmentHeader(bytes).kind !== "pdf") {
        throw new Error("PDF形式として確認できませんでした");
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }));
      this.runtime.attachmentUrls.add(url);
      return url;
    });
  loadAttachment = async (id: string, expectedVaultId?: string) => {
    const epoch = this.runtime.generation;
    this.actions.transition.assertOpenGeneration(epoch);
    const { asset, bytes } = await this.loadVerifiedAttachment(id, expectedVaultId, epoch);
    bytes.fill(0);
    return asset;
  };
  quarantinedAttachments = async () => {
    const store = this.runtime.requireStore();
    this.actions.transition.assertOpenGeneration(this.runtime.generation);
    return store.quarantinedAttachments();
  };
  recoverQuarantinedAttachment = async (id: string, expectedVaultId?: string) =>
    this.loadAttachment(id, expectedVaultId);
  discardQuarantinedAttachment = async (id: string) => {
    const store = this.runtime.requireStore();
    this.actions.transition.assertOpenGeneration(this.runtime.generation);
    await store.clearQuarantinedAttachment(id);
  };
}
