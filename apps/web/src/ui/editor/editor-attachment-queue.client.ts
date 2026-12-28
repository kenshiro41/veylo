import {
  type AttachmentBlockType,
  isVeyloFileUrl,
} from "@/application/attachments/attachment-file";
import { prepareAttachmentFile } from "@/application/attachments/attachment-file.client";
import { errorMessage, report, useVault } from "@/application/vault.client";
import type {
  AttachmentBlockPayload,
  AttachmentPreviewState,
  AttachmentQueueEditor,
  AttachmentQueueItem,
  AttachmentUploadStage,
  AttachmentUploadTarget,
  EditorAttachmentSnapshot,
  EditorAttachmentUploader,
  QueueBlock,
} from "@/ui/editor/editor-attachment-types";

export type {
  AttachmentPreviewState,
  AttachmentQueueEditor,
  AttachmentQueueItem,
  AttachmentUploadStage,
  AttachmentUploadTarget,
  EditorAttachmentSnapshot,
  EditorAttachmentUploader,
};

type InternalQueueEntry = AttachmentQueueItem & {
  file?: File;
  target: AttachmentUploadTarget;
  batchId: string;
};
type AttachmentStore = {
  entries: InternalQueueEntry[];
  running: boolean;
  preview: AttachmentPreviewState;
  snapshot: EditorAttachmentSnapshot;
  controller: AbortController | null;
  batchAnchors: Map<string, { blockId?: string; usedEmptyAnchor: boolean }>;
  uploader?: EditorAttachmentUploader;
  listeners: Set<() => void>;
};

const CLOSED_PREVIEW: AttachmentPreviewState = { kind: "closed" };
const stores = new WeakMap<object, AttachmentStore>();
const PERMANENT_HINTS = [
  "HEIC/HEIF",
  "5MBまで",
  "5MB以下",
  "解像度が大きすぎる",
  "読み込めませんでした",
] as const;
const TERMINAL_HINTS = [
  "ロックされています",
  "閲覧のみ",
  "保管庫が変更されました",
  "対象のページが変更されました",
  "アカウントが切り替わりました",
] as const;

function createStore(): AttachmentStore {
  return {
    entries: [],
    running: false,
    preview: CLOSED_PREVIEW,
    snapshot: { items: [], running: false, preview: CLOSED_PREVIEW },
    controller: null,
    batchAnchors: new Map(),
    listeners: new Set(),
  };
}

function getStore(editor: object): AttachmentStore {
  const existing = stores.get(editor);
  if (existing) return existing;
  const created = createStore();
  stores.set(editor, created);
  return created;
}

function emit(store: AttachmentStore): void {
  store.snapshot = {
    items: store.entries.map(({ file: _f, target: _t, batchId: _b, ...item }) => item),
    running: store.running,
    preview: store.preview,
  };
  for (const listener of store.listeners) listener();
}

const isAbortError = (error: unknown) =>
  error instanceof DOMException && error.name === "AbortError";

function toBlockPayload(result: {
  url: string;
  name: string;
  blockType: AttachmentBlockType;
}): AttachmentBlockPayload {
  const props = { url: result.url, name: result.name };
  switch (result.blockType) {
    case "image":
      return { type: "image", props };
    case "video":
      return { type: "video", props };
    case "audio":
      return { type: "audio", props };
    case "file":
      return { type: "file", props };
  }
}

const FILE_BLOCK_SET = new Set(["image", "video", "audio", "file"]);

function isEmptyReplaceableAnchor(block: QueueBlock | undefined): boolean {
  if (!block) return false;
  if (block.type === "paragraph") return Array.isArray(block.content) && block.content.length === 0;
  return FILE_BLOCK_SET.has(block.type) && block.props.url === "";
}

function commitAttachmentBlock(
  editor: AttachmentQueueEditor,
  store: AttachmentStore,
  entry: InternalQueueEntry,
  result: { url: string; name: string; blockType: AttachmentBlockType },
): void {
  const payload = toBlockPayload(result);
  if (entry.target.mode === "replace") {
    const target = editor.getBlock(entry.target.blockId);
    if (target) editor.updateBlock(target, payload);
    return;
  }
  const batch = store.batchAnchors.get(entry.batchId) ?? {
    blockId: entry.target.anchorBlockId,
    usedEmptyAnchor: false,
  };
  const anchor = batch.blockId ? editor.getBlock(batch.blockId) : undefined;
  if (
    anchor &&
    entry.target.replaceEmptyAnchor &&
    !batch.usedEmptyAnchor &&
    isEmptyReplaceableAnchor(anchor)
  ) {
    const updated = editor.updateBlock(anchor, payload);
    store.batchAnchors.set(entry.batchId, { blockId: updated.id, usedEmptyAnchor: true });
    return;
  }
  const fallbackAnchor = anchor ?? editor.getTextCursorPosition().block;
  const placement = batch.usedEmptyAnchor ? "after" : (entry.target.placement ?? "after");
  const [inserted] = editor.insertBlocks([payload], fallbackAnchor, placement);
  store.batchAnchors.set(entry.batchId, { blockId: inserted.id, usedEmptyAnchor: true });
}

function updateEntry(store: AttachmentStore, id: string, patch: Partial<InternalQueueEntry>): void {
  const entry = store.entries.find((candidate) => candidate.id === id);
  if (!entry) return;
  Object.assign(entry, patch);
  emit(store);
}

function cancelQueuedEntries(store: AttachmentStore): void {
  for (const entry of store.entries) {
    if (entry.status === "queued") {
      entry.status = "cancelled";
      entry.file = undefined;
      entry.retryable = false;
    }
  }
}

async function runSingleEntry(
  editor: AttachmentQueueEditor,
  store: AttachmentStore,
  entry: InternalQueueEntry,
): Promise<"ok" | "stop"> {
  if (
    !entry.file ||
    !store.uploader ||
    !editor.isEditable ||
    useVault.getState().phase !== "open"
  ) {
    updateEntry(store, entry.id, {
      status: "error",
      error: !editor.isEditable ? "このワークスペースは閲覧のみです" : "保管庫が開かれていません",
      file: undefined,
      retryable: false,
    });
    return "stop";
  }

  const controller = new AbortController();
  store.controller = controller;
  updateEntry(store, entry.id, {
    status: "running",
    stage: "validating",
    error: undefined,
    notice: undefined,
  });

  try {
    const prepared = await prepareAttachmentFile(entry.file, {
      signal: controller.signal,
      onStage: (stage) => updateEntry(store, entry.id, { stage }),
    });
    const url = await store.uploader(prepared.file, {
      signal: controller.signal,
      onStage: (stage) =>
        updateEntry(store, entry.id, { stage: stage === "saving" ? "saving" : "encrypting" }),
    });
    if (controller.signal.aborted) {
      throw new DOMException("添付をキャンセルしました", "AbortError");
    }
    commitAttachmentBlock(editor, store, entry, {
      url,
      name: prepared.file.name,
      blockType: prepared.blockType,
    });
    updateEntry(store, entry.id, {
      name: prepared.file.name,
      status: "done",
      file: undefined,
      retryable: false,
      notice: prepared.notice,
      offlineSaved: typeof navigator !== "undefined" && !navigator.onLine,
    });
    return "ok";
  } catch (error) {
    if (isAbortError(error)) {
      updateEntry(store, entry.id, { status: "cancelled", file: undefined, retryable: false });
      return "stop";
    }
    const message = errorMessage(error);
    const terminal = TERMINAL_HINTS.some((hint) => message.includes(hint));
    const permanent = terminal || PERMANENT_HINTS.some((hint) => message.includes(hint));
    if (terminal) report(error);
    updateEntry(store, entry.id, {
      status: "error",
      error: message,
      retryable: !permanent,
      file: permanent ? undefined : entry.file,
    });
    return terminal ? "stop" : "ok";
  } finally {
    if (store.controller === controller) store.controller = null;
  }
}

const findNextQueued = (store: AttachmentStore) =>
  store.entries.find((entry) => entry.status === "queued");

async function processQueue(editor: AttachmentQueueEditor, store: AttachmentStore): Promise<void> {
  if (store.running) return;
  store.running = true;
  emit(store);
  try {
    for (let next = findNextQueued(store); next; next = findNextQueued(store)) {
      const outcome = await runSingleEntry(editor, store, next);
      if (outcome === "stop") {
        cancelQueuedEntries(store);
        break;
      }
    }
  } finally {
    store.running = false;
    store.controller = null;
    emit(store);
  }
}

export function subscribeEditorAttachments(editor: object, listener: () => void): () => void {
  const store = getStore(editor);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getEditorAttachmentSnapshot(editor: object): EditorAttachmentSnapshot {
  return getStore(editor).snapshot;
}

export function bindEditorAttachmentUploader(
  editor: object,
  uploader: EditorAttachmentUploader,
): () => void {
  const store = getStore(editor);
  store.uploader = uploader;
  return () => {
    if (store.uploader === uploader) store.uploader = undefined;
    abortAndClearAttachments(editor);
  };
}

export function enqueueAttachmentFiles(
  editor: AttachmentQueueEditor,
  files: readonly File[],
  target: AttachmentUploadTarget,
): void {
  if (files.length === 0) return;
  const store = getStore(editor);
  if (!store.running && store.entries.every((entry) => entry.status === "done")) store.entries = [];
  const batchId = crypto.randomUUID();
  const initialAnchor = target.mode === "insert" ? target.anchorBlockId : target.blockId;
  store.batchAnchors.set(batchId, { blockId: initialAnchor, usedEmptyAnchor: false });

  for (const file of target.mode === "replace" ? files.slice(0, 1) : files) {
    store.entries.push({
      id: crypto.randomUUID(),
      name: file.name || "添付ファイル",
      status: "queued",
      stage: "queued",
      retryable: false,
      offlineSaved: false,
      file,
      target,
      batchId,
    });
  }
  emit(store);
  processQueue(editor, store).catch(() => {});
}

export function cancelAttachmentUploads(editor: object): void {
  const store = getStore(editor);
  cancelQueuedEntries(store);
  store.controller?.abort();
  emit(store);
}

function resetEntriesForRetry(store: AttachmentStore, itemId?: string): boolean {
  let queued = false;
  for (const entry of store.entries) {
    if (itemId && entry.id !== itemId) continue;
    if (entry.status !== "error" || !entry.retryable || !entry.file) continue;
    entry.status = "queued";
    entry.stage = "queued";
    entry.error = undefined;
    queued = true;
  }
  return queued;
}

export function retryAttachmentUpload(editor: AttachmentQueueEditor, itemId: string): void {
  const store = getStore(editor);
  if (!resetEntriesForRetry(store, itemId)) return;
  emit(store);
  processQueue(editor, store).catch(() => {});
}

export function retryAllFailedAttachments(editor: AttachmentQueueEditor): void {
  const store = getStore(editor);
  if (!resetEntriesForRetry(store)) return;
  emit(store);
  processQueue(editor, store).catch(() => {});
}

function clearQueueStore(store: AttachmentStore): void {
  for (const entry of store.entries) entry.file = undefined;
  store.entries = [];
  store.batchAnchors.clear();
}

export function dismissAttachmentQueue(editor: object): void {
  const store = getStore(editor);
  if (store.running) return;
  clearQueueStore(store);
  emit(store);
}

export function abortAndClearAttachments(editor: object): void {
  const store = getStore(editor);
  store.controller?.abort();
  store.controller = null;
  clearQueueStore(store);
  store.running = false;
  store.preview = CLOSED_PREVIEW;
  emit(store);
}

export function openAttachmentPreview(
  editor: object,
  preview: Exclude<AttachmentPreviewState, { kind: "closed" }>,
): void {
  if (!isVeyloFileUrl(preview.url)) {
    report(new Error("外部ファイルの自動読み込みは無効です"));
    return;
  }
  const store = getStore(editor);
  store.preview = preview;
  emit(store);
}

export function closeAttachmentPreview(editor: object): void {
  const store = getStore(editor);
  if (store.preview.kind === "closed") return;
  store.preview = CLOSED_PREVIEW;
  emit(store);
}
