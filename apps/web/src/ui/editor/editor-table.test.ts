import { BlockNoteEditor } from "@blocknote/core";
import { TableHandlesExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import { withCollaboration } from "@blocknote/core/yjs";
import { BlockNoteViewRaw, ComponentsContext, TableHandlesController } from "@blocknote/react";
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { editorSchema } from "@/application/pages/editor-schema.client";
import {
  loadPage,
  prepareBody,
  readPage,
  snapshotPage,
} from "@/application/pages/page-crdt.client";
import { extractTableTextGrid } from "@/application/pages/table-tsv";
import { EDITOR_TABLE_OPTIONS, normalizeTableContent } from "@/application/pages/table-utils";
import { useVault } from "@/application/vault.client";
import { getEditorHistoryState } from "@/ui/editor/editor-block-actions.client";
import { editorComponents } from "@/ui/editor/editor-components.client";
import { EditorTableCellHandle, EditorTableHandle } from "@/ui/editor/editor-controllers.client";
import {
  addTableColumn,
  addTableRow,
  buildTableRowHandleContext,
  copyTableAsTsv,
  deleteTableColumn,
  deleteTableRow,
  getTableBlockContext,
  getTableCursorContext,
  mergeTableNeighbor,
  mergeTableSelection,
  moveTableColumn,
  moveTableRow,
  resetActiveTableColumnWidths,
  setTableCellColor,
  splitActiveTableCell,
  toggleTableHeader,
} from "@/ui/editor/editor-table-actions.client";
import { setEditorTextSelection } from "@/ui/editor/editor-table-context.client";
import {
  handleEditorPaste,
  tableEnhancementsExtension,
} from "@/ui/editor/editor-table-extension.client";
import { TablePreview } from "@/ui/page-preview-blocks";
import { createItem } from "@veylo/core";
import styles from "@/ui/editor/editor.module.css";

let container: HTMLDivElement;
let activeEditor: typeof editorSchema.BlockNoteEditor | undefined;
let activeDoc: Y.Doc | undefined;

const waitMenusClosed = async () => {
  await expect.poll(() => document.querySelectorAll('[role="menu"]').length).toBe(0);
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  activeEditor?.unmount();
  activeEditor = undefined;
  activeDoc?.destroy();
  activeDoc = undefined;
  container.remove();
});

function mountEditor(blocks: Array<Record<string, unknown>>) {
  const doc = new Y.Doc();
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: editorSchema,
      tables: EDITOR_TABLE_OPTIONS,
      extensions: [tableEnhancementsExtension],
      pasteHandler: handleEditorPaste,
      collaboration: {
        fragment: doc.getXmlFragment("body"),
        user: { name: "tester", color: "#2563eb" },
      },
    }),
  );
  editor.mount(container);
  editor.replaceBlocks(editor.document, blocks);
  activeEditor = editor;
  activeDoc = doc;
  return { editor, doc };
}

function tableGrid(editor: typeof editorSchema.BlockNoteEditor, blockId: string): string[][] {
  const block = editor.getBlock(blockId);
  if (!block || block.type !== "table") throw new Error("Missing table block");
  return extractTableTextGrid(normalizeTableContent(block.content));
}

function stopUndoCapture(editor: typeof editorSchema.BlockNoteEditor) {
  yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager.stopCapturing();
}

function focusCellDom(editor: typeof editorSchema.BlockNoteEditor, cell: Element) {
  const paragraph = cell.querySelector("p") ?? cell;
  const pos = editor.prosemirrorView.posAtDOM(paragraph, 0);
  setEditorTextSelection(editor, pos);
  editor.focus();
}

describe("table editing integration", () => {
  it("performs atomic row/column add, move, delete with Undo and zero mutations on invalid ops", () => {
    const { editor, doc } = mountEditor([
      {
        id: "t1",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    stopUndoCapture(editor);
    expect(addTableRow(editor, "below", { blockId: "t1", rowIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([
      ["A1", "B1"],
      ["", ""],
      ["A2", "B2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t1")).toEqual([
      ["A1", "B1"],
      ["A2", "B2"],
    ]);

    stopUndoCapture(editor);
    expect(moveTableRow(editor, "down", { blockId: "t1", rowIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([
      ["A2", "B2"],
      ["A1", "B1"],
    ]);
    editor.undo();

    stopUndoCapture(editor);

    expect(addTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["A1", "", "B1"]);
    expect(moveTableColumn(editor, "right", { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["", "A1", "B1"]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 0 })).toBe(true);
    expect(tableGrid(editor, "t1")[0]).toEqual(["A1", "B1"]);
    expect(deleteTableRow(editor, { blockId: "t1", rowIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([["A1", "B1"]]);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t1")).toEqual([["A1"]]);

    let yUpdates = 0;
    const onUpdate = () => {
      yUpdates++;
    };
    doc.on("update", onUpdate);
    const historyBefore = getEditorHistoryState(editor);

    // Deleting the sole remaining row or column and moving out of bounds must be no-ops.
    expect(deleteTableRow(editor, { blockId: "t1", rowIndex: 0 })).toBe(false);
    expect(deleteTableColumn(editor, { blockId: "t1", colIndex: 0 })).toBe(false);
    expect(moveTableRow(editor, "up", { blockId: "t1", rowIndex: 0 })).toBe(false);
    expect(moveTableColumn(editor, "left", { blockId: "t1", colIndex: 0 })).toBe(false);

    doc.off("update", onUpdate);
    expect(yUpdates).toBe(0);
    expect(getEditorHistoryState(editor)).toEqual(historyBefore);
  });

  it("merges without losing text, splits cleanly, round-trips CRDT, Markdown, and TablePreview", () => {
    const { editor } = mountEditor([
      {
        id: "t2",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    expect(toggleTableHeader(editor, "row", "t2")).toBe(true);
    expect(toggleTableHeader(editor, "column", "t2")).toBe(true);
    expect(
      setTableCellColor(editor, {
        kind: "background",
        color: "yellow",
        scope: "cell",
        target: { blockId: "t2", rowIndex: 0, colIndex: 1 },
      }),
    ).toBe(true);
    expect(mergeTableNeighbor(editor, "right", { blockId: "t2", rowIndex: 0, colIndex: 0 })).toBe(
      true,
    );

    const mergedBlock = editor.getBlock("t2");
    expect(mergedBlock?.type).toBe("table");
    if (!mergedBlock || mergedBlock.type !== "table") return;
    const normalized = normalizeTableContent(mergedBlock.content);
    expect(normalized.headerRows).toBe(1);
    expect(normalized.headerCols).toBe(1);
    expect(normalized.rows[0].cells[0].props.colspan).toBe(2);
    expect(tableGrid(editor, "t2")[0][0]).toContain("A1");
    expect(tableGrid(editor, "t2")[0][0]).toContain("B1");

    // CRDT snapshot round-trip
    const loadedPage = loadPage({ ...createItem(), blocks: [mergedBlock] }, crypto.randomUUID());
    prepareBody(loadedPage);
    const reopened = loadPage(snapshotPage(loadedPage), loadedPage.base);
    const roundTripped = readPage(reopened).blocks[0];
    loadedPage.doc.destroy();
    reopened.doc.destroy();
    expect(roundTripped).toMatchObject({ type: "table" });

    // Markdown export contains header/text
    const markdown = editor.blocksToMarkdownLossy([mergedBlock]);
    expect(markdown).toContain("A1");
    expect(markdown).toContain("B1");

    // Viewer TablePreview renders semantic th, colSpan, and attributes
    const previewHost = document.createElement("div");
    const root = createRoot(previewHost);
    flushSync(() => {
      root.render(
        createElement(TablePreview, {
          content: mergedBlock.content,
          renderInline: (value) =>
            Array.isArray(value)
              ? value.map((item: unknown) =>
                  typeof item === "object" && item !== null && "text" in item
                    ? String(item.text)
                    : "",
                )
              : "",
        }),
      );
    });
    expect(previewHost.querySelector('th[scope="col"][colspan="2"]')).not.toBeNull();
    expect(previewHost.querySelector('th[scope="row"]')).not.toBeNull();
    root.unmount();

    // Split restores 2 columns on row 0
    expect(splitActiveTableCell(editor, { blockId: "t2", rowIndex: 0, colIndex: 0 })).toBe(true);
    expect(getTableBlockContext(editor, "t2", { row: 0, col: 0 })?.colCount).toBe(2);
    expect(tableGrid(editor, "t2")[0][0]).toContain("A1");
  });

  it("appends a row on Tab in the last cell, guards IME Enter, and pastes TSV grids", () => {
    const { editor } = mountEditor([
      {
        id: "t3",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["L1", "R1"] }, { cells: ["L2", "R2"] }],
        },
      },
    ]);

    const cells = container.querySelectorAll("td");
    focusCellDom(editor, cells[cells.length - 1]);
    const lastCtx = getTableCursorContext(editor);
    expect(lastCtx?.absRow).toBe(1);
    expect(lastCtx?.absCol).toBe(1);

    // IME Enter must not move out of the table or add rows.
    const imeEvent = new KeyboardEvent("keydown", {
      key: "Enter",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(imeEvent);
    expect(tableGrid(editor, "t3")).toHaveLength(2);

    // Safari IME confirmation reports Tab with keyCode=229 and isComposing=false.
    const tab229Event = new KeyboardEvent("keydown", {
      key: "Tab",
      isComposing: false,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(tab229Event, "keyCode", { value: 229 });
    container.dispatchEvent(tab229Event);
    expect(tableGrid(editor, "t3")).toHaveLength(2);

    // Tab at last cell appends a new row.
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    container.dispatchEvent(tabEvent);
    expect(tableGrid(editor, "t3")).toHaveLength(3);
    expect(getTableCursorContext(editor)).toMatchObject({ absRow: 2, absCol: 0 });

    // Pasting plain-text TSV expands and populates cells in one Undo step.
    stopUndoCapture(editor);
    focusCellDom(editor, container.querySelectorAll("td")[0]);
    expect(getTableCursorContext(editor)).toMatchObject({ absRow: 0, absCol: 0 });
    const transfer = new DataTransfer();
    transfer.setData("text/plain", "X1\tY1\tZ1\nX2\tY2\tZ2");
    const pasteEvent = new ClipboardEvent("paste", {
      clipboardData: transfer,
      bubbles: true,
      cancelable: true,
    });
    const handled = handleEditorPaste({
      event: pasteEvent,
      editor,
      defaultPasteHandler: () => false,
    });
    expect(handled).toBe(true);
    expect(tableGrid(editor, "t3").slice(0, 2)).toEqual([
      ["X1", "Y1", "Z1"],
      ["X2", "Y2", "Z2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t3")[0][0]).toBe("L1");
  });

  it.for(["colspan", "rowspan"])(
    "rejects a TSV paste across a %s at an offset without changing the document",
    (span) => {
      const merged = { type: "tableCell", content: "Merged", props: { [span]: 2 } };
      const { editor } = mountEditor([
        {
          id: "merged",
          type: "table",
          content: {
            type: "tableContent",
            columnWidths: [100, 100, 100],
            rows: [
              { cells: ["A", "B", "C"] },
              { cells: span === "colspan" ? ["D", merged] : ["D", merged, "F"] },
              { cells: span === "colspan" ? ["G", "H", "I"] : ["G", "I"] },
            ],
          },
        },
      ]);
      focusCellDom(editor, container.querySelectorAll("td")[4]);
      expect(getTableCursorContext(editor)).toMatchObject({ absRow: 1, absCol: 1 });
      const before = editor.document;
      const transfer = new DataTransfer();
      transfer.setData("text/plain", "X\tY\nZ");
      const delegate = vi.fn(() => false);
      try {
        expect(
          handleEditorPaste({
            event: new ClipboardEvent("paste", { clipboardData: transfer }),
            editor,
            defaultPasteHandler: delegate,
          }),
        ).toBe(true);
        expect(delegate).not.toHaveBeenCalled();
        expect(editor.document).toEqual(before);
        expect(useVault.getState().error).toContain("結合セル");
      } finally {
        useVault.setState({ error: "" });
      }
    },
  );

  it("handles row/column colors, width resets, TSV clipboard results, paste delegation, and guards", async () => {
    const { editor } = mountEditor([
      { id: "p0", type: "paragraph", content: "outside table" },
      {
        id: "t4",
        type: "table",
        content: {
          type: "tableContent",
          columnWidths: [140, 140],
          rows: [
            { cells: [{ type: "tableCell", content: "Merged", props: { colspan: 2 } }] },
            { cells: ["A2", "B2"] },
          ],
        },
      },
    ]);

    // Actions on a non-table block must safely return false.
    expect(addTableRow(editor, "below", { blockId: "p0", rowIndex: 0 })).toBe(false);
    expect(addTableColumn(editor, "right", { blockId: "p0", colIndex: 0 })).toBe(false);
    expect(deleteTableRow(editor, { blockId: "p0", rowIndex: 0 })).toBe(false);
    expect(deleteTableColumn(editor, { blockId: "p0", colIndex: 0 })).toBe(false);
    expect(moveTableRow(editor, "down", { blockId: "p0", rowIndex: 0 })).toBe(false);
    expect(moveTableColumn(editor, "right", { blockId: "p0", colIndex: 0 })).toBe(false);
    expect(toggleTableHeader(editor, "row", "p0")).toBe(false);
    expect(mergeTableNeighbor(editor, "down", { blockId: "p0", rowIndex: 0, colIndex: 0 })).toBe(
      false,
    );
    expect(splitActiveTableCell(editor, { blockId: "p0", rowIndex: 0, colIndex: 0 })).toBe(false);
    expect(
      setTableCellColor(editor, {
        kind: "text",
        color: "blue",
        scope: "row",
        target: { blockId: "p0", rowIndex: 0, colIndex: 0 },
      }),
    ).toBe(false);
    expect(await copyTableAsTsv(editor)).toBe(false);

    // Row and column scoped colors (column spans deduplicated across colspan=2 row).
    expect(
      setTableCellColor(editor, {
        kind: "text",
        color: "blue",
        scope: "row",
        target: { blockId: "t4", rowIndex: 1, colIndex: 0 },
      }),
    ).toBe(true);
    expect(
      setTableCellColor(editor, {
        kind: "background",
        color: "green",
        scope: "column",
        target: { blockId: "t4", rowIndex: 1, colIndex: 0 },
      }),
    ).toBe(true);
    const coloredBlock = editor.getBlock("t4");
    if (!coloredBlock || coloredBlock.type !== "table") throw new Error("Missing t4");
    const colored = normalizeTableContent(coloredBlock.content);
    expect(colored.rows[1]?.cells[0]?.props.textColor).toBe("blue");
    expect(colored.rows[1]?.cells[1]?.props.textColor).toBe("blue");
    expect(colored.rows[0]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(colored.rows[1]?.cells[0]?.props.backgroundColor).toBe("green");

    // Reset column widths: true when custom widths present, false once cleared.
    expect(resetActiveTableColumnWidths(editor, "t4")).toBe(true);
    expect(resetActiveTableColumnWidths(editor, "t4")).toBe(false);

    // Merge down after splitting row 0 back into 2 columns.
    expect(splitActiveTableCell(editor, { blockId: "t4", rowIndex: 0, colIndex: 0 })).toBe(true);
    expect(mergeTableNeighbor(editor, "down", { blockId: "t4", rowIndex: 0, colIndex: 0 })).toBe(
      true,
    );
    expect(getTableBlockContext(editor, "t4", { row: 0, col: 0 })?.cell.props.rowspan).toBe(2);

    // Single-cell mergeTableSelection returns false; multi-cell wrapper merges cleanly.
    const td = container.querySelector("td");
    if (!td) throw new Error("Missing td");
    focusCellDom(editor, td);
    expect(mergeTableSelection(editor)).toBe(false);
    expect(splitActiveTableCell(editor, { blockId: "t4", rowIndex: 0, colIndex: 0 })).toBe(true);

    // TSV clipboard success & failure branches.
    const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const originalDescriptor = Object.getOwnPropertyDescriptor(navigator.clipboard, "writeText");
    const written: string[] = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => {
        written.push(text);
      },
    });
    try {
      expect(await copyTableAsTsv(editor)).toBe(true);
      expect(written[0]).toContain("Merged");
      Object.defineProperty(navigator.clipboard, "writeText", {
        configurable: true,
        value: async () => {
          throw new Error("denied");
        },
      });
      expect(await copyTableAsTsv(editor)).toBe(false);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
      expect(await copyTableAsTsv(editor)).toBe(false);
    } finally {
      if (originalClipboardDescriptor) {
        Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
      if (originalDescriptor) {
        Object.defineProperty(navigator.clipboard, "writeText", originalDescriptor);
      }
    }

    // Paste delegation branches.
    let delegated = 0;
    const delegate = () => {
      delegated += 1;
      return false;
    };
    const bnTransfer = new DataTransfer();
    bnTransfer.setData("blocknote/html", "<p>x</p>");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: bnTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    const htmlTableTransfer = new DataTransfer();
    htmlTableTransfer.setData("text/html", "<table><tr><td>1</td></tr></table>");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: htmlTableTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    const plainTransfer = new DataTransfer();
    plainTransfer.setData("text/plain", "single cell text");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: plainTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    expect(delegated).toBe(3);

    // Non-editable editor and Shift+Tab / non-last-cell Tab / IME Process / copy guards.
    const processEvent = new KeyboardEvent("keydown", {
      key: "Process",
      bubbles: true,
      cancelable: true,
    });
    const stopSpy = vi.spyOn(processEvent, "stopPropagation");
    container.dispatchEvent(processEvent);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    stopSpy.mockRestore();
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }),
    );
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    const copyTransfer = new DataTransfer();
    container.dispatchEvent(
      new ClipboardEvent("copy", { clipboardData: copyTransfer, bubbles: true }),
    );
    expect(copyTransfer.getData("text/plain")).toBe("");
    editor.isEditable = false;
    const tsvTransfer = new DataTransfer();
    tsvTransfer.setData("text/plain", "1\t2\n3\t4");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: tsvTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    editor.isEditable = true;
    editor.setTextCursorPosition("p0");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: tsvTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);

    // Real spy-free multi-cell CellSelection via Shift+Click driving TSV copy, mergeTableSelection, and TSV cut.
    const t4Cells = Array.from(container.querySelectorAll("td"));
    const firstT4 = t4Cells.at(0);
    const secondT4 = t4Cells.at(1);
    const thirdT4 = t4Cells.at(2);
    const fourthT4 = t4Cells.at(3);
    if (!firstT4 || !secondT4 || !thirdT4 || !fourthT4) {
      throw new Error("Missing adjacent table cells");
    }
    focusCellDom(editor, firstT4);
    await userEvent.click(page.elementLocator(secondT4), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    const multiCopyTransfer = new DataTransfer();
    container.dispatchEvent(
      new ClipboardEvent("copy", { clipboardData: multiCopyTransfer, bubbles: true }),
    );
    expect(multiCopyTransfer.getData("text/plain")).toContain("\t");
    expect(mergeTableSelection(editor)).toBe(true);
    expect(getTableBlockContext(editor, "t4", { row: 0, col: 0 })?.cell.props.colspan).toBe(2);

    focusCellDom(editor, thirdT4);
    await userEvent.click(page.elementLocator(fourthT4), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    const multiCutTransfer = new DataTransfer();
    container.dispatchEvent(
      new ClipboardEvent("cut", { clipboardData: multiCutTransfer, bubbles: true }),
    );
    expect(multiCutTransfer.getData("text/plain")).toContain("\t");

    // stopPropagation() on a multi-cell cut must not leak stale TSV to a subsequent single-cell cut.
    let cutBlocked = false;
    const blocker = (event: Event) => {
      cutBlocked = true;
      event.stopPropagation();
    };
    const editorHost = container.querySelector<HTMLElement>(".bn-editor") ?? container;
    focusCellDom(editor, thirdT4);
    await userEvent.click(page.elementLocator(fourthT4), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    editorHost.addEventListener("cut", blocker, true);
    try {
      const blockedCutTransfer = new DataTransfer();
      editorHost.dispatchEvent(
        new ClipboardEvent("cut", { clipboardData: blockedCutTransfer, bubbles: true }),
      );
    } finally {
      editorHost.removeEventListener("cut", blocker, true);
    }
    expect(cutBlocked).toBe(true);
    focusCellDom(editor, thirdT4);
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(false);
    const singleCutTransfer = new DataTransfer();
    container.dispatchEvent(
      new ClipboardEvent("cut", { clipboardData: singleCutTransfer, bubbles: true }),
    );
    expect(singleCutTransfer.getData("text/plain")).not.toContain("\t");

    // Extra Tab guards: read-only editor and IME composing Tab must not append rows.
    editor.isEditable = false;
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    editor.isEditable = true;
    const composingTab = new KeyboardEvent("keydown", {
      key: "Tab",
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    const composingStop = vi.spyOn(composingTab, "stopPropagation");
    container.dispatchEvent(composingTab);
    expect(composingStop).toHaveBeenCalledTimes(1);
    composingStop.mockRestore();
  });

  it("applies row-scope cell colors to rowspan cells spanning into the target row", () => {
    const { editor } = mountEditor([
      {
        id: "t-span",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
        },
      },
    ]);

    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-span", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    expect(
      setTableCellColor(editor, {
        kind: "background",
        color: "green",
        scope: "row",
        target: { blockId: "t-span", rowIndex: 1, colIndex: 0 },
      }),
    ).toBe(true);

    const block = editor.getBlock("t-span");
    expect(block?.type).toBe("table");
    if (!block || block.type !== "table") return;
    const normalized = normalizeTableContent(block.content);
    expect(normalized.rows[0]?.cells[0]?.props.rowspan).toBe(2);
    expect(normalized.rows[0]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(normalized.rows[1]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(normalized.rows[0]?.cells[1]?.props.backgroundColor).toBe("default");
  });

  it("drives desktop table row, column, and cell handle menus", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    await page.viewport(1280, 900);
    const doc = new Y.Doc();
    const editor = BlockNoteEditor.create(
      withCollaboration({
        schema: editorSchema,
        tables: EDITOR_TABLE_OPTIONS,
        dictionary: ja,
        collaboration: {
          fragment: doc.getXmlFragment("body"),
          user: { name: "tester", color: "#2563eb" },
        },
      }),
    );
    const root = createRoot(container);
    container.style.padding = "48px";
    try {
      flushSync(() => {
        root.render(
          createElement(
            ComponentsContext.Provider,
            { value: editorComponents },
            createElement(
              BlockNoteViewRaw<
                typeof editorSchema.blockSchema,
                typeof editorSchema.inlineContentSchema,
                typeof editorSchema.styleSchema
              >,
              {
                className: `veylo-editor ${styles.root}`,
                editor,
                theme: "light",
                sideMenu: false,
                formattingToolbar: false,
                slashMenu: false,
                linkToolbar: false,
                filePanel: false,
                tableHandles: false,
                emojiPicker: false,
              },
              createElement(TableHandlesController, {
                tableHandle: EditorTableHandle,
                tableCellHandle: EditorTableCellHandle,
              }),
            ),
          ),
        );
      });
      editor.replaceBlocks(editor.document, [
        {
          id: "t-desk",
          type: "table",
          content: {
            type: "tableContent",
            columnWidths: [140, 140],
            rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
          },
        },
      ]);

      const firstCell = page.elementLocator(container.querySelectorAll("td")[0]);
      await userEvent.hover(firstCell);
      const rowHandle = page.getByRole("button", { name: "行を操作", exact: true });
      const colHandle = page.getByRole("button", { name: "列を操作", exact: true });
      await expect.element(rowHandle).toBeVisible();
      await expect.element(colHandle).toBeVisible();

      // Row handle menu
      const openRowMenu = async (rowIndex = 0) => {
        await waitMenusClosed();
        const cell = container.querySelectorAll("tr")[rowIndex]?.querySelector("td, th");
        if (!cell) throw new Error(`Missing row ${rowIndex} cell`);
        await userEvent.hover(page.elementLocator(cell));
        await expect.element(rowHandle).toBeVisible();
        await userEvent.click(rowHandle);
      };
      await openRowMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.add_below_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(3);

      await openRowMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(4);

      await openRowMenu(0);
      await userEvent.click(page.getByRole("menuitem", { name: "行を下へ移動" }));
      await openRowMenu(1);
      await userEvent.click(page.getByRole("menuitem", { name: "行を上へ移動" }));
      await openRowMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.drag_handle.header_row_menuitem }),
      );
      await openRowMenu(0);
      await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
      await userEvent.click(
        page
          .getByRole("menuitem", {
            name: `${ja.color_picker.text_title}: ${ja.color_picker.colors.blue}`,
          })
          .first(),
      );
      await openRowMenu(0);
      await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
      await userEvent.click(
        page
          .getByRole("menuitem", {
            name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.yellow}`,
          })
          .first(),
      );
      await openRowMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk").length).toBe(3);

      // Column handle menu — default rowIndex = 0 verifies row 0 hover exposes the column handle
      const openColMenu = async (colIndex = 0, rowIndex = 0) => {
        await waitMenusClosed();
        const rows = Array.from(container.querySelectorAll("tr"));
        const targetRow = rows.at(rowIndex) ?? rows.at(0);
        const cell = targetRow
          ? Array.from(targetRow.querySelectorAll("td, th")).at(colIndex)
          : null;
        if (!cell) throw new Error(`Missing column ${colIndex} cell`);
        await userEvent.hover(page.elementLocator(cell));
        await expect.element(colHandle).toBeVisible();
        await userEvent.click(colHandle);
      };
      await openColMenu(0);
      await userEvent.click(page.getByRole("menuitem", { name: "列幅を均等化" }));
      await expect
        .poll(() => {
          const blk = editor.getBlock("t-desk");
          return (
            blk?.type === "table" &&
            normalizeTableContent(blk.content).columnWidths.every((w) => w === undefined)
          );
        })
        .toBe(true);

      await openColMenu(0);
      await expect
        .element(page.getByRole("menuitem", { name: "列幅を均等化" }))
        .not.toBeInTheDocument();
      await expect
        .element(page.getByRole("menuitem", { name: "列を左へ移動" }))
        .toHaveAttribute("aria-disabled", "true");
      await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
      await userEvent.click(
        page
          .getByRole("menuitem", {
            name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.blue}`,
          })
          .first(),
      );

      await openColMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.add_right_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(3);
      await openColMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.add_left_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(4);
      await openColMenu(0);
      await userEvent.click(page.getByRole("menuitem", { name: "列を右へ移動" }));
      await openColMenu(1);
      await userEvent.click(page.getByRole("menuitem", { name: "列を左へ移動" }));
      await openColMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.drag_handle.header_column_menuitem }),
      );
      await openColMenu(0);
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.delete_column_menuitem }),
      );
      await expect.poll(() => tableGrid(editor, "t-desk")[0]?.length).toBe(3);

      // Cell handle menu
      const openCellMenu = async () => {
        await waitMenusClosed();
        await userEvent.hover(page.elementLocator(container.querySelectorAll("td, th")[0]));
        await expect
          .poll(() => container.querySelector(".bn-table-cell-handle") !== null)
          .toBe(true);
        const cellHandle = container.querySelector(".bn-table-cell-handle");
        if (!cellHandle) throw new Error("Missing table cell handle");
        await userEvent.click(page.elementLocator(cellHandle));
      };
      await openCellMenu();
      await userEvent.click(page.getByRole("menuitem", { name: "右のセルと結合" }));
      await expect.poll(() => container.querySelector('[colspan="2"]')).not.toBeNull();
      await openCellMenu();
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
      );
      await expect.poll(() => container.querySelector('[colspan="2"]')).toBeNull();
      await openCellMenu();
      await userEvent.click(page.getByRole("menuitem", { name: "下のセルと結合" }));
      await expect.poll(() => container.querySelector('[rowspan="2"]')).not.toBeNull();
      await openCellMenu();
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.split_cell_menuitem }),
      );
      await expect.poll(() => container.querySelector('[rowspan="2"]')).toBeNull();

      // Real spy-free multi-cell CellSelection via Shift+Click across two adjacent cells
      const dragCells = Array.from(container.querySelectorAll("td, th"));
      const firstDragCell = dragCells.at(0);
      const secondDragCell = dragCells.at(1);
      if (!firstDragCell || !secondDragCell) {
        throw new Error("Missing adjacent cells for Shift+Click selection");
      }
      focusCellDom(editor, firstDragCell);
      await userEvent.click(page.elementLocator(secondDragCell), { modifiers: ["Shift"] });
      await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
      expect(mergeTableSelection(editor)).toBe(true);
      await expect.poll(() => container.querySelector('[colspan="2"]')).not.toBeNull();
    } finally {
      editor.getExtension(TableHandlesExtension)?.unfreezeHandles();
      flushSync(() => root.unmount());
      doc.destroy();
      await page.viewport(prevW, prevH);
    }
  });

  it("uses caller rowIndex for column ops under colspan, deletes fully rowspanned rows, and focuses top-left on reverse merge", async () => {
    const { editor } = mountEditor([
      {
        id: "t-colspan",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1", "C1", "D1"] }, { cells: ["A2", "B2", "C2", "D2"] }],
        },
      },
      {
        id: "t-rowspan",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["R1A", "R1B"] }, { cells: ["R2A", "R2B"] }, { cells: ["R3A", "R3B"] }],
        },
      },
      {
        id: "t-rev",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["L1", "M1", "R1"] }, { cells: ["L2", "M2", "R2"] }],
        },
      },
    ]);

    // 4-column table with row 0 cols 0-1 merged (colspan=2): row 0 has 3 cells, row 1 has 4 cells.
    expect(
      mergeTableNeighbor(editor, "right", { blockId: "t-colspan", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    // Col 2 on row 1 is C (cannot move left into colspan=2, moves right swapping C and D).
    expect(
      moveTableColumn(editor, "left", { blockId: "t-colspan", rowIndex: 1, colIndex: 2 }),
    ).toBe(false);
    expect(
      moveTableColumn(editor, "right", { blockId: "t-colspan", rowIndex: 1, colIndex: 2 }),
    ).toBe(true);
    expect(tableGrid(editor, "t-colspan")).toEqual([
      ["A1\nB1", "", "D1", "C1"],
      ["A2", "B2", "D2", "C2"],
    ]);
    // Deleting row 1 colIndex 3 removes C (out of bounds on row 0).
    expect(deleteTableColumn(editor, { blockId: "t-colspan", rowIndex: 1, colIndex: 3 })).toBe(
      true,
    );
    expect(tableGrid(editor, "t-colspan")).toEqual([
      ["A1\nB1", "", "D1"],
      ["A2", "B2", "D2"],
    ]);
    // Deleting row 1 colIndex 1 removes B and shrinks row 0 colspan from 2 to 1 (must not remove D).
    expect(deleteTableColumn(editor, { blockId: "t-colspan", rowIndex: 1, colIndex: 1 })).toBe(
      true,
    );
    expect(tableGrid(editor, "t-colspan")).toEqual([
      ["A1\nB1", "D1"],
      ["A2", "D2"],
    ]);

    // Row 1 completely covered by rowspan=2 from row 0 (rows[1].cells.length === 0).
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-rowspan", rowIndex: 0, colIndex: 0 }),
    ).toBe(true);
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-rowspan", rowIndex: 0, colIndex: 1 }),
    ).toBe(true);
    const spannedBlock = editor.getBlock("t-rowspan");
    expect(spannedBlock?.type).toBe("table");
    if (spannedBlock?.type === "table") {
      expect(normalizeTableContent(spannedBlock.content).rows[1]?.cells).toHaveLength(0);
    }
    expect(deleteTableRow(editor, { blockId: "t-rowspan", rowIndex: 99 })).toBe(false);
    expect(deleteTableRow(editor, { blockId: "missing-block", rowIndex: 0 })).toBe(false);
    expect(moveTableRow(editor, "down", { blockId: "t-rowspan", rowIndex: 1 })).toBe(false);
    expect(deleteTableRow(editor, { blockId: "t-rowspan", rowIndex: 1 })).toBe(true);
    expect(tableGrid(editor, "t-rowspan")).toEqual([
      ["R1A\nR2A", "R1B\nR2B"],
      ["R3A", "R3B"],
    ]);

    // Reverse-direction Shift+Click selection (col 1 -> col 0) focuses the merged top-left cell (0, 0).
    const tables = container.querySelectorAll("table");
    const revTable = tables.item(2);
    const revCells = Array.from(revTable.querySelectorAll("td, th"));
    const revLeft = revCells.at(0);
    const revMid = revCells.at(1);
    if (!revLeft || !revMid) throw new Error("Missing cells in t-rev");
    focusCellDom(editor, revMid);
    await userEvent.click(page.elementLocator(revLeft), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    expect(mergeTableSelection(editor)).toBe(true);
    await expect
      .poll(() => {
        const ctx = getTableCursorContext(editor);
        return ctx ? { blockId: ctx.blockId, row: ctx.rowIndex, col: ctx.colIndex } : null;
      })
      .toEqual({ blockId: "t-rev", row: 0, col: 0 });
  });

  it("renders and operates the desktop row handle menu on a fully rowspanned row", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    await page.viewport(1280, 900);
    const doc = new Y.Doc();
    const editor = BlockNoteEditor.create(
      withCollaboration({
        schema: editorSchema,
        tables: EDITOR_TABLE_OPTIONS,
        dictionary: ja,
        collaboration: {
          fragment: doc.getXmlFragment("body"),
          user: { name: "tester", color: "#2563eb" },
        },
      }),
    );
    const root = createRoot(container);
    container.style.padding = "48px";
    try {
      flushSync(() => {
        root.render(
          createElement(
            ComponentsContext.Provider,
            { value: editorComponents },
            createElement(
              BlockNoteViewRaw<
                typeof editorSchema.blockSchema,
                typeof editorSchema.inlineContentSchema,
                typeof editorSchema.styleSchema
              >,
              {
                className: `veylo-editor ${styles.root}`,
                editor,
                theme: "light",
                sideMenu: false,
                formattingToolbar: false,
                slashMenu: false,
                linkToolbar: false,
                filePanel: false,
                tableHandles: false,
                emojiPicker: false,
              },
              createElement(TableHandlesController, {
                tableHandle: EditorTableHandle,
                tableCellHandle: EditorTableCellHandle,
              }),
            ),
          ),
        );
      });
      editor.replaceBlocks(editor.document, [
        {
          id: "t-row-menu",
          type: "table",
          content: {
            type: "tableContent",
            rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }],
          },
        },
      ]);
      expect(
        mergeTableNeighbor(editor, "down", { blockId: "t-row-menu", rowIndex: 0, colIndex: 0 }),
      ).toBe(true);
      expect(
        mergeTableNeighbor(editor, "down", { blockId: "t-row-menu", rowIndex: 0, colIndex: 1 }),
      ).toBe(true);

      const initialBlock = editor.getBlock("t-row-menu");
      if (!initialBlock || initialBlock.type !== "table") throw new Error("Missing table block");
      expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, -1)).toBeNull();
      expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, 99)).toBeNull();
      expect(buildTableRowHandleContext("t-row-menu", initialBlock.content, 1)).toMatchObject({
        blockId: "t-row-menu",
        rowIndex: 1,
        canDeleteRow: true,
        textColor: "default",
        backgroundColor: "default",
      });

      const handles = editor.getExtension(TableHandlesExtension);
      if (!handles) throw new Error("Missing TableHandlesExtension");
      const rowHandle = page.getByRole("button", { name: "行を操作", exact: true });

      const openRow1Menu = async () => {
        await waitMenusClosed();
        const block = editor.getBlock("t-row-menu");
        if (!block || block.type !== "table") throw new Error("Missing table block");
        const tbody = container.querySelector("tbody");
        if (!tbody) throw new Error("Missing table tbody");
        const rect = tbody.getBoundingClientRect();
        const widgetContainer =
          container.querySelector<HTMLElement>(".table-widgets-container") ?? undefined;
        handles.freezeHandles();
        handles.store.setState({
          show: true,
          showAddOrRemoveRowsButton: false,
          showAddOrRemoveColumnsButton: false,
          referencePosCell: rect,
          referencePosTable: rect,
          block,
          rowIndex: 1,
          colIndex: undefined,
          draggingState: undefined,
          widgetContainer,
        });
        await expect.poll(() => handles.store.state?.rowIndex).toBe(1);
        await expect.element(rowHandle).toBeVisible();
        await userEvent.click(rowHandle);
      };

      await openRow1Menu();
      await expect
        .element(page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }))
        .toBeVisible();
      await expect
        .element(page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }))
        .toBeVisible();
      await userEvent.click(page.getByRole("menuitem", { name: ja.drag_handle.colors_menuitem }));
      await userEvent.click(
        page
          .getByRole("menuitem", {
            name: `${ja.color_picker.background_title}: ${ja.color_picker.colors.blue}`,
          })
          .first(),
      );
      await expect
        .poll(() => {
          const blk = editor.getBlock("t-row-menu");
          if (blk?.type !== "table") return [];
          return normalizeTableContent(blk.content).rows[0].cells.map(
            (c) => c.props.backgroundColor,
          );
        })
        .toEqual(["blue", "blue"]);

      await openRow1Menu();
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.add_above_menuitem }),
      );
      await expect
        .poll(() => {
          const blk = editor.getBlock("t-row-menu");
          if (blk?.type !== "table") return null;
          const norm = normalizeTableContent(blk.content);
          return {
            rows: norm.rows.length,
            insertedCells: norm.rows[1]?.cells.length,
            spans: norm.rows[0]?.cells.map((c) => c.props.rowspan),
          };
        })
        .toEqual({ rows: 3, insertedCells: 0, spans: [3, 3] });

      await openRow1Menu();
      await userEvent.click(
        page.getByRole("menuitem", { name: ja.table_handle.delete_row_menuitem }),
      );
      await expect
        .poll(() => {
          const blk = editor.getBlock("t-row-menu");
          if (blk?.type !== "table") return null;
          const norm = normalizeTableContent(blk.content);
          return {
            rows: norm.rows.length,
            spans: norm.rows[0]?.cells.map((c) => c.props.rowspan),
          };
        })
        .toEqual({ rows: 2, spans: [2, 2] });
    } finally {
      editor.getExtension(TableHandlesExtension)?.unfreezeHandles();
      flushSync(() => root.unmount());
      doc.destroy();
      await page.viewport(prevW, prevH);
    }
  });

  it("appends a row at the bottom on Tab from a bottom-right rowspan cell and ignores non-bottom spans", async () => {
    const { editor } = mountEditor([
      {
        id: "t-tab-end",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: ["A1", "B1"] }, { cells: ["A2", "B2"] }, { cells: ["A3", "B3"] }],
        },
      },
      {
        id: "t-tab-mid",
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            { cells: ["M1", "N1"] },
            { cells: ["M2", "N2"] },
            { cells: ["M3", "N3"] },
            { cells: ["M4", "N4"] },
          ],
        },
      },
    ]);

    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-tab-end", rowIndex: 1, colIndex: 1 }),
    ).toBe(true);
    expect(
      mergeTableNeighbor(editor, "down", { blockId: "t-tab-mid", rowIndex: 0, colIndex: 1 }),
    ).toBe(true);

    const tables = container.querySelectorAll("table");
    const midSpan = tables.item(1).querySelector('td[rowspan="2"]');
    if (!midSpan) throw new Error("Missing mid rowspan cell");
    focusCellDom(editor, midSpan);
    await expect.poll(() => getTableCursorContext(editor)?.cell.props.rowspan).toBe(2);
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(tableGrid(editor, "t-tab-mid")).toHaveLength(4);

    const endSpan = tables.item(0).querySelector('td[rowspan="2"]');
    if (!endSpan) throw new Error("Missing bottom-right rowspan cell");
    focusCellDom(editor, endSpan);
    await expect
      .poll(() => {
        const ctx = getTableCursorContext(editor);
        return ctx ? { id: ctx.blockId, span: ctx.cell.props.rowspan } : null;
      })
      .toEqual({ id: "t-tab-end", span: 2 });
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    await expect.poll(() => tableGrid(editor, "t-tab-end").length).toBe(4);
    const updatedBlock = editor.getBlock("t-tab-end");
    if (!updatedBlock || updatedBlock.type !== "table") throw new Error("Missing updated block");
    const updated = normalizeTableContent(updatedBlock.content);
    expect(updated.rows[1]?.cells[1]?.props.rowspan).toBe(2);
    expect(updated.rows[3]?.cells).toHaveLength(2);
  });
});
