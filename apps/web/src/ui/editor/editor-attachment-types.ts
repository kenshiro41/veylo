import { type UploadAttachmentOptions } from "@/application/attachments/vault-attachments.client";

export type AttachmentBlockPayload =
  | { type: "image"; props: { url: string; name: string } }
  | { type: "video"; props: { url: string; name: string } }
  | { type: "audio"; props: { url: string; name: string } }
  | { type: "file"; props: { url: string; name: string } };

export type QueueBlock = {
  id: string;
  type: string;
  content?: unknown;
  props: Record<string, unknown>;
};

export type AttachmentQueueEditor = {
  readonly isEditable: boolean;
  getBlock: (id: string) => QueueBlock | undefined;
  getTextCursorPosition: () => { block: QueueBlock };
  updateBlock: (block: string | { id: string }, update: AttachmentBlockPayload) => { id: string };
  insertBlocks: (
    blocks: AttachmentBlockPayload[],
    referenceBlock: string | { id: string },
    placement?: "before" | "after",
  ) => { id: string }[];
};

export type AttachmentUploadStage =
  | "queued"
  | "validating"
  | "converting"
  | "encrypting"
  | "saving";

type AttachmentUploadStatus = "queued" | "running" | "done" | "error" | "cancelled";

export type AttachmentUploadTarget =
  | {
      mode: "insert";
      anchorBlockId?: string;
      placement?: "before" | "after";
      replaceEmptyAnchor?: boolean;
    }
  | { mode: "replace"; blockId: string };

export type AttachmentQueueItem = {
  id: string;
  name: string;
  status: AttachmentUploadStatus;
  stage: AttachmentUploadStage;
  error?: string;
  notice?: string;
  retryable: boolean;
  offlineSaved: boolean;
};

export type AttachmentPreviewState =
  | { kind: "closed" }
  | {
      kind: "image" | "pdf";
      blockId: string;
      url: string;
      name: string;
      caption: string;
      alt?: string;
      returnFocusTo?: HTMLElement | null;
    };

export type EditorAttachmentSnapshot = {
  items: readonly AttachmentQueueItem[];
  running: boolean;
  preview: AttachmentPreviewState;
};

export type EditorAttachmentUploader = (
  file: File,
  options?: UploadAttachmentOptions,
) => Promise<string>;
