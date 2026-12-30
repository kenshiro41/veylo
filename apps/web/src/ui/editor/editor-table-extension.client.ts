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
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  classifyHtmlPasteSource,
  hasMarkdownSyntax,
  hasRichHtmlStructure,
  sanitizePastedHtml,
  sanitizePastedMarkdown,
} from "@/ui/editor/editor-paste";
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

type PasteCapableEditor = TableActionEditor &
  AttachmentQueueEditor & {
    prosemirrorState: Pick<VeyloEditor["prosemirrorState"], "doc" | "selection">;
    pasteHTML: (html: string, rawHTML?: boolean) => void;
    pasteMarkdown: (markdown: string) => void;
    pasteText: (text: string) => void;
  };

function isInsideCodeBlock(editor: PasteCapableEditor): boolean {
  const { $from, $to } = editor.prosemirrorState.selection;
  return Boolean($from.parent.type.spec.code && $to.parent.type.spec.code);
}

function handleRichOrPlainPaste(event: ClipboardEvent, editor: PasteCapableEditor): boolean {
  const data = event.clipboardData;
  if (!data) return false;
  const plainText = data.getData("text/plain");
  if (isInsideCodeBlock(editor)) {
    if (!plainText) return false;
    editor.pasteText(plainText);
    return true;
  }
  if (data.getData("blocknote/html") || data.types.includes("vscode-editor-data")) {
    return false;
  }
  const baseUrl = window.location.href;
  const markdown = data.getData("text/markdown");
  if (markdown) {
    editor.pasteMarkdown(sanitizePastedMarkdown(markdown, baseUrl));
    return true;
  }
  const rawHtml = data.getData("text/html");
  if (rawHtml) {
    const source = classifyHtmlPasteSource(rawHtml);
    if (
      source === "html" &&
      plainText &&
      hasMarkdownSyntax(plainText) &&
      !hasRichHtmlStructure(rawHtml)
    ) {
      editor.pasteMarkdown(sanitizePastedMarkdown(plainText, baseUrl));
      return true;
    }
    const sanitized = sanitizePastedHtml(rawHtml, baseUrl);
    if (sanitized.trim()) {
      editor.pasteHTML(sanitized);
      return true;
    }
  }
  if (!plainText) return false;
  if (hasMarkdownSyntax(plainText)) {
    editor.pasteMarkdown(sanitizePastedMarkdown(plainText, baseUrl));
    return true;
  }
  editor.pasteText(plainText);
  return true;
}

/** Paste handler intercepting clipboard files, TSV grids, and untrusted HTML/Markdown while delegating internal formats. */
export function handleEditorPaste({
  event,
  editor,
  defaultPasteHandler,
}: {
  event: ClipboardEvent;
  editor: PasteCapableEditor;
  defaultPasteHandler: () => boolean | undefined;
}): boolean | undefined {
  if (!editor.isEditable) return false;
  if (handleEditorAttachmentPaste(event, editor)) return true;
  if (handleTablePasteEvent(event, editor)) return true;
  if (handleRichOrPlainPaste(event, editor)) return true;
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

function syncFocusableTableWrappers(root: HTMLElement): void {
  for (const wrapper of root.querySelectorAll<HTMLElement>(".tableWrapper")) {
    if (!wrapper.hasAttribute("tabindex")) wrapper.setAttribute("tabindex", "0");
  }
}

/** BlockNote extension for IME-safe table keys, Tab row append, keyboard-scrollable wrappers, and TSV clipboard copy/cut. */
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
    syncFocusableTableWrappers(dom);
    const wrapperObserver = new MutationObserver(() => syncFocusableTableWrappers(dom));
    wrapperObserver.observe(dom, { childList: true, subtree: true });
    dom.addEventListener("keydown", onKeyDown, true);
    copyHost.addEventListener("copy", onCopy);
    copyHost.addEventListener("cut", onCutCapture, true);
    copyHost.addEventListener("cut", onCutBubble);
    return () => {
      wrapperObserver.disconnect();
      dom.removeEventListener("keydown", onKeyDown, true);
      copyHost.removeEventListener("copy", onCopy);
      copyHost.removeEventListener("cut", onCutCapture, true);
      copyHost.removeEventListener("cut", onCutBubble);
    };
  },
}))();
