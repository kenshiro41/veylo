import { assert, describe, expect, it } from "vite-plus/test";
import type { editorSchema } from "@/application/pages/editor-schema.client";
import { normalizeTableContent } from "@/application/pages/table-utils";
import { getTableCursorContext, mergeTableNeighbor } from "@/ui/editor/editor-table-actions.client";
import { handleEditorPaste } from "@/ui/editor/editor-table-extension.client";
import {
  mountEditor,
  requireTableBlock,
  tableGrid,
  stopUndoCapture,
  focusCellDom,
  registerTableHooks,
  container,
} from "./editor-table.fixture";

registerTableHooks();

function getCursorSpan(editor: typeof editorSchema.BlockNoteEditor) {
  const ctx = getTableCursorContext(editor);
  return ctx ? { id: ctx.blockId, span: ctx.cell.props.rowspan } : null;
}

describe("table editing integration", () => {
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
    expect(tableGrid(editor, "t3").slice(0, 2)).toStrictEqual([
      ["X1", "Y1", "Z1"],
      ["X2", "Y2", "Z2"],
    ]);
    editor.undo();
    expect(tableGrid(editor, "t3")[0][0]).toBe("L1");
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
    assert(midSpan);
    focusCellDom(editor, midSpan);
    await expect.poll(() => getTableCursorContext(editor)?.cell.props.rowspan).toBe(2);
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    expect(tableGrid(editor, "t-tab-mid")).toHaveLength(4);

    const endSpan = tables.item(0).querySelector('td[rowspan="2"]');
    assert(endSpan);
    focusCellDom(editor, endSpan);
    await expect.poll(() => getCursorSpan(editor)).toStrictEqual({ id: "t-tab-end", span: 2 });
    container.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }),
    );
    await expect.poll(() => tableGrid(editor, "t-tab-end").length).toBe(4);
    const updatedBlock = requireTableBlock(editor, "t-tab-end");
    const updated = normalizeTableContent(updatedBlock.content);
    expect(updated.rows[1]?.cells[1]?.props.rowspan).toBe(2);
    expect(updated.rows[3]?.cells).toHaveLength(2);
  });
});
