import { createExtension } from "@blocknote/core";
import {
  applyTsvGridToTable,
  extractTableTextGrid,
  parseTsvGrid,
  serializeTableToTsv,
} from "@/application/pages/table-tsv";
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
  return commitTableUpdate(editor, ctx.blockId, next, { row: ctx.rowIndex, col: ctx.colIndex });
}

/** Paste handler intercepting plain-text TSV grids inside table cells while delegating all else. */
export function handleEditorPaste({
  event,
  editor,
  defaultPasteHandler,
}: {
  event: ClipboardEvent;
  editor: TableActionEditor;
  defaultPasteHandler: () => boolean | undefined;
}): boolean | undefined {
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
    event.isComposing ||
    !editor.isEditable
  ) {
    return false;
  }
  const ctx = getTableCursorContext(editor);
  if (!ctx || ctx.hasMultiCellSelection) return false;
  return ctx.absRow === ctx.rowCount - 1 && ctx.absCol + ctx.cell.props.colspan >= ctx.colCount;
}

function createKeyDownHandler(editor: TableActionEditor) {
  return (event: KeyboardEvent) => {
    if (
      event.key === "Process" ||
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
      rowIndex: ctx.absRow,
      colIndex: 0,
    });
  };
}

function createCopyHandler(editor: TableActionEditor) {
  return (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (!data) return;
    const ctx = getTableCursorContext(editor);
    if (!ctx || !ctx.hasMultiCellSelection) return;
    const tsv = serializeTableToTsv(extractTableTextGrid(ctx.table, ctx.selectionRect));
    data.setData("text/plain", tsv);
  };
}

/** BlockNote extension for IME-safe table keys, Tab row append, and TSV clipboard copy. */
export const tableEnhancementsExtension = createExtension(({ editor }) => ({
  key: "tableEnhancements",
  mount({ dom }) {
    const onKeyDown = createKeyDownHandler(editor);
    const onCopyOrCut = createCopyHandler(editor);
    const copyHost = dom.parentElement ?? dom;
    dom.addEventListener("keydown", onKeyDown, true);
    copyHost.addEventListener("copy", onCopyOrCut);
    copyHost.addEventListener("cut", onCopyOrCut);
    return () => {
      dom.removeEventListener("keydown", onKeyDown, true);
      copyHost.removeEventListener("copy", onCopyOrCut);
      copyHost.removeEventListener("cut", onCopyOrCut);
    };
  },
}))();
