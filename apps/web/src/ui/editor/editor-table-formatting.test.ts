import { assert, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { normalizeTableContent } from "@/application/pages/table-utils";
import {
  addTableColumn,
  addTableRow,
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
import { handleEditorPaste } from "@/ui/editor/editor-table-extension.client";
import {
  mountEditor,
  requireTableBlock,
  focusCellDom,
  registerTableHooks,
  container,
} from "./editor-table.fixture";

registerTableHooks();

function preserveClipboardOnFinish() {
  const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  const originalDescriptor = Object.getOwnPropertyDescriptor(navigator.clipboard, "writeText");
  onTestFinished(() => {
    if (originalClipboardDescriptor) {
      Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
    if (originalDescriptor) {
      Object.defineProperty(navigator.clipboard, "writeText", originalDescriptor);
    }
  });
}

function getEditorHost() {
  return container.querySelector<HTMLElement>(".bn-editor") ?? container;
}

describe("table editing integration", () => {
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
    editor.setTextCursorPosition("p0");
    expect(await copyTableAsTsv(editor)).toBe(false);

    expect(setTableCellColor(editor, { scope: "row", kind: "text", color: "blue" })).toBe(false);
    expect(setTableCellColor(editor, { scope: "cell", kind: "text", color: "blue" })).toBe(false);
    expect(resetActiveTableColumnWidths(editor)).toBe(false);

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
    const coloredBlock = requireTableBlock(editor, "t4");
    const colored = normalizeTableContent(coloredBlock.content);
    expect(colored.rows[1]?.cells[0]?.props.textColor).toBe("blue");
    expect(colored.rows[1]?.cells[1]?.props.textColor).toBe("blue");
    expect(colored.rows[0]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(colored.rows[1]?.cells[0]?.props.backgroundColor).toBe("green");

    // Coloring the spanned row updates its single cell without changing the row below.
    expect(
      setTableCellColor(editor, {
        scope: "row",
        kind: "text",
        color: "red",
        target: { blockId: "t4", rowIndex: 0 },
      }),
    ).toBe(true);
    const rows = normalizeTableContent(requireTableBlock(editor, "t4").content).rows;
    expect(rows[0].cells).toHaveLength(1);
    expect(rows[0].cells[0].props.textColor).toBe("red");
    expect(rows[1].cells[0].props.textColor).toBe("blue");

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
    assert(td);
    focusCellDom(editor, td);
    expect(mergeTableSelection(editor)).toBe(false);
    expect(splitActiveTableCell(editor, { blockId: "t4", rowIndex: 0, colIndex: 0 })).toBe(true);

    // TSV clipboard success & failure branches.
    preserveClipboardOnFinish();
    const written: string[] = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => {
        written.push(text);
      },
    });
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

    // Paste delegation & safe-paste branches.
    let delegated = 0;
    const delegate = () => {
      delegated += 1;
      return false;
    };
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste"),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    expect(delegated).toBe(1);
    const bnTransfer = new DataTransfer();
    bnTransfer.setData("blocknote/html", "<p>x</p>");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: bnTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(false);
    expect(delegated).toBe(2);
    const htmlTableTransfer = new DataTransfer();
    htmlTableTransfer.setData("text/html", "<table><tr><td>1</td></tr></table>");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: htmlTableTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(true);
    const plainTransfer = new DataTransfer();
    plainTransfer.setData("text/plain", "single cell text");
    expect(
      handleEditorPaste({
        event: new ClipboardEvent("paste", { clipboardData: plainTransfer }),
        editor,
        defaultPasteHandler: delegate,
      }),
    ).toBe(true);
    expect(delegated).toBe(2);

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
    ).toBe(true);

    // Real spy-free multi-cell CellSelection via Shift+Click driving TSV copy, mergeTableSelection, and TSV cut.
    const t4Cells = Array.from(container.querySelectorAll("td"));
    const firstT4 = t4Cells.at(0);
    const secondT4 = t4Cells.at(1);
    const thirdT4 = t4Cells.at(2);
    const fourthT4 = t4Cells.at(3);
    assert(firstT4);
    assert(secondT4);
    assert(thirdT4);
    assert(fourthT4);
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
    const editorHost = getEditorHost();
    focusCellDom(editor, thirdT4);
    await userEvent.click(page.elementLocator(fourthT4), { modifiers: ["Shift"] });
    await expect.poll(() => getTableCursorContext(editor)?.hasMultiCellSelection).toBe(true);
    editorHost.addEventListener("cut", blocker, true);
    onTestFinished(() => editorHost.removeEventListener("cut", blocker, true));
    const blockedCutTransfer = new DataTransfer();
    editorHost.dispatchEvent(
      new ClipboardEvent("cut", { clipboardData: blockedCutTransfer, bubbles: true }),
    );
    editorHost.removeEventListener("cut", blocker, true);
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

    const block = requireTableBlock(editor, "t-span");
    const normalized = normalizeTableContent(block.content);
    expect(normalized.rows[0]?.cells[0]?.props.rowspan).toBe(2);
    expect(normalized.rows[0]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(normalized.rows[1]?.cells[0]?.props.backgroundColor).toBe("green");
    expect(normalized.rows[0]?.cells[1]?.props.backgroundColor).toBe("default");
  });
});
