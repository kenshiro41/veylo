import { createExtension } from "@blocknote/core";
import {
  type AttachmentQueueEditor,
  enqueueAttachmentFiles,
} from "@/ui/editor/editor-attachment-queue.client";

type DropEditor = AttachmentQueueEditor & {
  domElement?: HTMLElement | null;
  prosemirrorView: {
    posAtCoords: (coords: { left: number; top: number }) => { pos: number } | null;
    domAtPos: (pos: number) => { node: Node };
  };
};

/** Extract concrete `File` instances from a clipboard or drag-and-drop `DataTransfer`. */
export function extractTransferFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files: File[] = [];
  if (data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0) return files;
  }
  return Array.from(data.files);
}

/** Return true only when a drag/drop transfer carries OS files rather than internal editor blocks. */
export function hasExternalFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  if (data.types.includes("blocknote/html")) return false;
  return data.types.includes("Files") || data.files.length > 0;
}

/** Intercept pasted image/file payloads before BlockNote's default handler so validation and progress apply. */
export function handleEditorAttachmentPaste(
  event: ClipboardEvent,
  editor: AttachmentQueueEditor,
): boolean {
  if (!editor.isEditable) return false;
  const data = event.clipboardData;
  if (!data || data.types.includes("blocknote/html")) return false;
  const files = extractTransferFiles(data);
  if (files.length === 0) return false;
  event.preventDefault();
  const anchorBlock = editor.getTextCursorPosition().block;
  const isEmptyParagraph =
    anchorBlock.type === "paragraph" &&
    Array.isArray(anchorBlock.content) &&
    anchorBlock.content.length === 0;
  enqueueAttachmentFiles(editor, files, {
    mode: "insert",
    anchorBlockId: anchorBlock.id,
    placement: "after",
    replaceEmptyAnchor: isEmptyParagraph,
  });
  return true;
}

function resolveDropTarget(
  editor: DropEditor,
  event: DragEvent,
): { anchorBlockId?: string; placement: "before" | "after" } {
  const coords = { left: event.clientX, top: event.clientY };
  const pos = editor.prosemirrorView.posAtCoords(coords);
  const targetElement =
    event.target instanceof Element ? event.target.closest<HTMLElement>("[data-id]") : null;
  let blockId = targetElement?.dataset.id;
  if (!blockId && pos) {
    const domAtPos = editor.prosemirrorView.domAtPos(pos.pos).node;
    const el = domAtPos instanceof Element ? domAtPos : domAtPos.parentElement;
    blockId = el?.closest<HTMLElement>("[data-id]")?.dataset.id;
  }
  if (!blockId) {
    return { anchorBlockId: editor.getTextCursorPosition().block.id, placement: "after" };
  }
  const blockEl = editor.domElement?.querySelector<HTMLElement>(
    `[data-id="${CSS.escape(blockId)}"]`,
  );
  const rect = blockEl?.getBoundingClientRect();
  const placement = rect && event.clientY < (rect.top + rect.bottom) / 2 ? "before" : "after";
  return { anchorBlockId: blockId, placement };
}

/** BlockNote extension for PC multi-file drag-and-drop with visual drop feedback and local validation. */
export const attachmentDropExtension = createExtension(({ editor }) => ({
  key: "attachmentDrop",
  mount({ dom }) {
    const root = dom.closest<HTMLElement>(".veylo-editor") ?? dom;
    let dragDepth = 0;

    const clearDropActive = () => {
      dragDepth = 0;
      root.removeAttribute("data-file-drop-active");
    };

    const onDragEnter = (event: DragEvent) => {
      if (!editor.isEditable || !hasExternalFiles(event.dataTransfer)) return;
      dragDepth += 1;
      root.setAttribute("data-file-drop-active", "true");
    };

    const onDragOver = (event: DragEvent) => {
      if (!editor.isEditable || !hasExternalFiles(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      root.setAttribute("data-file-drop-active", "true");
    };

    const onDragLeave = (event: DragEvent) => {
      if (!hasExternalFiles(event.dataTransfer)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) root.removeAttribute("data-file-drop-active");
    };

    const onDrop = (event: DragEvent) => {
      clearDropActive();
      if (!editor.isEditable || !hasExternalFiles(event.dataTransfer)) return;
      const files = extractTransferFiles(event.dataTransfer);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      const target = resolveDropTarget(editor, event);
      enqueueAttachmentFiles(editor, files, {
        mode: "insert",
        anchorBlockId: target.anchorBlockId,
        placement: target.placement,
      });
    };

    dom.addEventListener("dragenter", onDragEnter, true);
    dom.addEventListener("dragover", onDragOver, true);
    dom.addEventListener("dragleave", onDragLeave, true);
    dom.addEventListener("drop", onDrop, true);
    return () => {
      clearDropActive();
      dom.removeEventListener("dragenter", onDragEnter, true);
      dom.removeEventListener("dragover", onDragOver, true);
      dom.removeEventListener("dragleave", onDragLeave, true);
      dom.removeEventListener("drop", onDrop, true);
    };
  },
}))();
