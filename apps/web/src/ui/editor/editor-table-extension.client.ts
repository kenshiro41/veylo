import { createExtension } from "@blocknote/core";
import {
  applyTsvGridToTable,
  extractTableTextGrid,
  parseTsvGrid,
  serializeTableToTsv,
} from "@/application/pages/table-tsv";
import { useVault } from "@/application/vault.client";
import { handleEditorAttachmentPaste } from "@/ui/editor/editor-attachment-drop.client";
import { type AttachmentQueueEditor } from "@/ui/editor/editor-attachment-queue.client";
import {
  type TableActionEditor,
  addTableRow,
  commitTableUpdate,
  getTableCursorContext,
} from "@/ui/editor/editor-table-actions.client";

function handleTablePasteEvent(event: ClipboardEvent, editor: TableActionEditor): boolean {
  if (!editor.isEditable) return false;
  const data = event.clipboardData;
  if (!data) return false;
  if (data.getData("blocknote/html")) return false;
  const html = data.getData("text/html");
  if (/<table[\s>]/i.test(html)) return false;
  const grid = parseTsvGrid(data.getData("text/plain"));
  if (!grid) return false;
  const ctx = getTableCursorContext(editor);
  if (!ctx) return false;
  const next = applyTsvGridToTable(ctx.table, { row: ctx.absRow, col: ctx.absCol }, grid);
  if (!next) {
    useVault.setState({
      error: "貼り付け範囲に結合セルがあります。セルの結合を解除してから貼り付けてください。",
    });
    return true;
  }
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

/** Paste handler intercepting clipboard files and plain-text TSV grids while delegating all else. */
export function handleEditorPaste({
  event,
  editor,
  defaultPasteHandler,
}: {
  event: ClipboardEvent;
  editor: TableActionEditor & AttachmentQueueEditor;
  defaultPasteHandler: () => boolean | undefined;
}): boolean | undefined {
  if (handleEditorAttachmentPaste(event, editor)) return true;
  if (handleTablePasteEvent(event, editor)) return true;
  return defaultPasteHandler();
}

function shouldAppendRowOnTab(event: KeyboardEvent, editor: TableActionEditor): boolean {
  if (
    event.key !== "Tab" ||
    event.shiftKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    !editor.isEditable
  ) {
    return false;
  }
  const ctx = getTableCursorContext(editor);
  if (!ctx || ctx.hasMultiCellSelection) return false;
  return (
    ctx.absRow + ctx.cell.props.rowspan >= ctx.rowCount &&
    ctx.absCol + ctx.cell.props.colspan >= ctx.colCount
  );
}

function createKeyDownHandler(editor: TableActionEditor) {
  return (event: KeyboardEvent) => {
    if (
      event.key === "Process" ||
      Reflect.get(event, "keyCode") === 229 ||
      (event.isComposing && (event.key === "Enter" || event.key === "Tab"))
    ) {
      if (getTableCursorContext(editor)) event.stopPropagation();
      return;
    }
    if (!shouldAppendRowOnTab(event, editor)) return;
    const ctx = getTableCursorContext(editor);
    if (!ctx) return;
    event.preventDefault();
    event.stopPropagation();
    addTableRow(editor, "below", {
      blockId: ctx.blockId,
      rowIndex: ctx.rowCount - 1,
      colIndex: 0,
    });
  };
}

function getSelectedTableTsv(editor: TableActionEditor): string | null {
  const ctx = getTableCursorContext(editor);
  if (!ctx || !ctx.hasMultiCellSelection) return null;
  return serializeTableToTsv(extractTableTextGrid(ctx.table, ctx.selectionRect));
}

function createCopyHandler(editor: TableActionEditor) {
  return (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data) return;
    const tsv = getSelectedTableTsv(editor);
    if (tsv === null) return;
    data.setData("text/plain", tsv);
  };
}

/** BlockNote extension for IME-safe table keys, Tab row append, and TSV clipboard copy/cut. */
export const tableEnhancementsExtension = createExtension(({ editor }) => ({
  key: "tableEnhancements",
  mount({ dom }) {
    const onKeyDown = createKeyDownHandler(editor);
    const onCopy = createCopyHandler(editor);
    const copyHost = dom.parentElement ?? dom;
    // BlockNote's cut handler deletes the CellSelection before bubbling; capture TSV per event.
    const cutTsvByEvent = new WeakMap<ClipboardEvent, string>();
    const onCutCapture = (event: ClipboardEvent) => {
      const tsv = getSelectedTableTsv(editor);
      if (tsv !== null) cutTsvByEvent.set(event, tsv);
    };
    const onCutBubble = (event: ClipboardEvent) => {
      const tsv = cutTsvByEvent.get(event) ?? getSelectedTableTsv(editor);
      cutTsvByEvent.delete(event);
      if (tsv === null || !event.clipboardData) return;
      event.clipboardData.setData("text/plain", tsv);
    };
    dom.addEventListener("keydown", onKeyDown, true);
    copyHost.addEventListener("copy", onCopy);
    copyHost.addEventListener("cut", onCutCapture, true);
    copyHost.addEventListener("cut", onCutBubble);
    return () => {
      dom.removeEventListener("keydown", onKeyDown, true);
      copyHost.removeEventListener("copy", onCopy);
      copyHost.removeEventListener("cut", onCutCapture, true);
      copyHost.removeEventListener("cut", onCutBubble);
    };
  },
}))();
