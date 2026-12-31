import { TableHandlesExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
  ColorPickerButton,
  TableCellMenu,
  TableHandleMenu,
  useBlockNoteEditor,
  useComponentsContext,
  useExtensionState,
  usePortalElement,
} from "@blocknote/react";
import type { BlockColor } from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  type TableCursorContext,
  type TableRowHandleContext,
  addTableColumn,
  addTableRow,
  buildTableBlockContext,
  buildTableRowHandleContext,
  deleteTableColumn,
  deleteTableRow,
  mergeTableNeighbor,
  moveTableColumn,
  moveTableRow,
  resetActiveTableColumnWidths,
  setTableCellColor,
  splitActiveTableCell,
  toggleTableHeader,
} from "@/ui/editor/editor-table-actions.client";
import { BLOCK_COLORS } from "@/ui/editor/mobile-block-colors.client";
import { Icon } from "@/ui/primitives/icon";

function useHandleState() {
  const editor: VeyloEditor = useBlockNoteEditor();
  const state = useExtensionState(TableHandlesExtension, {
    editor,
    selector: (current) => {
      const cell = current && current.kind !== "resize" ? current.cell : undefined;
      return {
        blockId: current?.blockId,
        rowIndex: cell?.row,
        colIndex: cell?.col,
      };
    },
  });
  return { editor, state };
}

function useHandleTarget() {
  const { editor, state } = useHandleState();
  const block = state.blockId !== undefined ? editor.getBlock(state.blockId) : undefined;
  const rowIndex = state.rowIndex ?? 0;
  const colIndex = state.colIndex ?? 0;
  const ctx =
    block?.type === "table"
      ? buildTableBlockContext(block.id, block.content, { row: rowIndex, col: colIndex })
      : null;
  return { editor, ctx };
}

function useRowHandleTarget() {
  const { editor, state } = useHandleState();
  const block = state.blockId !== undefined ? editor.getBlock(state.blockId) : undefined;
  const rowIndex = state.rowIndex;
  const ctx =
    block?.type === "table" && rowIndex !== undefined
      ? buildTableRowHandleContext(block.id, block.content, rowIndex)
      : null;
  return { editor, ctx };
}

function useAction(run: () => void) {
  return () => {
    run();
  };
}

function AxisColorItem({
  editor,
  blockId,
  rowIndex,
  colIndex,
  scope,
  kind,
  color,
  selected,
}: {
  editor: VeyloEditor;
  blockId: string;
  rowIndex: number;
  colIndex: number;
  scope: "row" | "column";
  kind: "text" | "background";
  color: BlockColor;
  selected: boolean;
}) {
  const ui = useComponentsContext();
  const handleSelect = useAction(() => {
    setTableCellColor(editor, {
      kind,
      color,
      scope,
      target: { blockId, rowIndex, colIndex },
    });
  });
  if (!ui) return null;
  const title = kind === "text" ? ja.color_picker.text_title : ja.color_picker.background_title;
  return (
    <ui.Generic.Menu.Item checked={selected} onClick={handleSelect}>
      {`${title}: ${ja.color_picker.colors[color]}`}
    </ui.Generic.Menu.Item>
  );
}

function TableAxisColorSubmenu({
  editor,
  blockId,
  rowIndex,
  colIndex,
  textColor,
  backgroundColor,
  scope,
}: {
  editor: VeyloEditor;
  blockId: string;
  rowIndex: number;
  colIndex: number;
  textColor: string;
  backgroundColor: string;
  scope: "row" | "column";
}) {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  if (!ui) return null;
  return (
    <ui.Generic.Menu.Root position="right" sub portalElement={portalElement}>
      <ui.Generic.Menu.Trigger sub>
        <ui.Generic.Menu.Item
          className="bn-menu-item"
          subTrigger
          icon={<Icon name="palette" size={14} />}
        >
          {ja.drag_handle.colors_menuitem}
        </ui.Generic.Menu.Item>
      </ui.Generic.Menu.Trigger>
      <ui.Generic.Menu.Dropdown sub className="bn-menu-dropdown bn-color-picker-dropdown">
        {BLOCK_COLORS.map((color) => (
          <AxisColorItem
            key={`text-${color}`}
            editor={editor}
            blockId={blockId}
            rowIndex={rowIndex}
            colIndex={colIndex}
            scope={scope}
            kind="text"
            color={color}
            selected={textColor === color}
          />
        ))}
        {BLOCK_COLORS.map((color) => (
          <AxisColorItem
            key={`bg-${color}`}
            editor={editor}
            blockId={blockId}
            rowIndex={rowIndex}
            colIndex={colIndex}
            scope={scope}
            kind="background"
            color={color}
            selected={backgroundColor === color}
          />
        ))}
      </ui.Generic.Menu.Dropdown>
    </ui.Generic.Menu.Root>
  );
}

function RowMenuItems({ editor, ctx }: { editor: VeyloEditor; ctx: TableRowHandleContext }) {
  const ui = useComponentsContext();
  const target = { blockId: ctx.blockId, rowIndex: ctx.rowIndex };
  const onAddAbove = useAction(() => addTableRow(editor, "above", target));
  const onAddBelow = useAction(() => addTableRow(editor, "below", target));
  const onMoveUp = useAction(() => moveTableRow(editor, "up", target));
  const onMoveDown = useAction(() => moveTableRow(editor, "down", target));
  const onToggleHeader = useAction(() => toggleTableHeader(editor, "row", ctx.blockId));
  const onDelete = useAction(() => deleteTableRow(editor, target));
  if (!ui) return null;
  return (
    <>
      <ui.Generic.Menu.Item onClick={onAddAbove}>
        {ja.table_handle.add_above_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item onClick={onAddBelow}>
        {ja.table_handle.add_below_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMoveRowUp} onClick={onMoveUp}>
        行を上へ移動
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMoveRowDown} onClick={onMoveDown}>
        行を下へ移動
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item checked={ctx.hasHeaderRow} onClick={onToggleHeader}>
        {ja.drag_handle.header_row_menuitem}
      </ui.Generic.Menu.Item>
      <TableAxisColorSubmenu
        editor={editor}
        blockId={ctx.blockId}
        rowIndex={ctx.rowIndex}
        colIndex={0}
        textColor={ctx.textColor}
        backgroundColor={ctx.backgroundColor}
        scope="row"
      />
      <ui.Generic.Menu.Item disabled={!ctx.canDeleteRow} onClick={onDelete}>
        {ja.table_handle.delete_row_menuitem}
      </ui.Generic.Menu.Item>
    </>
  );
}

function ColumnMenuItems({ editor, ctx }: { editor: VeyloEditor; ctx: TableCursorContext }) {
  const ui = useComponentsContext();
  const target = { blockId: ctx.blockId, rowIndex: ctx.rowIndex, colIndex: ctx.colIndex };
  const onAddLeft = useAction(() => addTableColumn(editor, "left", target));
  const onAddRight = useAction(() => addTableColumn(editor, "right", target));
  const onMoveLeft = useAction(() => moveTableColumn(editor, "left", target));
  const onMoveRight = useAction(() => moveTableColumn(editor, "right", target));
  const onToggleHeader = useAction(() => toggleTableHeader(editor, "column", ctx.blockId));
  const onResetWidths = useAction(() => resetActiveTableColumnWidths(editor, ctx.blockId));
  const onDelete = useAction(() => deleteTableColumn(editor, target));
  if (!ui) return null;
  return (
    <>
      <ui.Generic.Menu.Item onClick={onAddLeft}>
        {ja.table_handle.add_left_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item onClick={onAddRight}>
        {ja.table_handle.add_right_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMoveColLeft} onClick={onMoveLeft}>
        列を左へ移動
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMoveColRight} onClick={onMoveRight}>
        列を右へ移動
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item checked={ctx.hasHeaderCol} onClick={onToggleHeader}>
        {ja.drag_handle.header_column_menuitem}
      </ui.Generic.Menu.Item>
      {ctx.hasCustomWidths ? (
        <ui.Generic.Menu.Item onClick={onResetWidths}>列幅を均等化</ui.Generic.Menu.Item>
      ) : null}
      <TableAxisColorSubmenu
        editor={editor}
        blockId={ctx.blockId}
        rowIndex={ctx.rowIndex}
        colIndex={ctx.colIndex}
        textColor={ctx.cell.props.textColor}
        backgroundColor={ctx.cell.props.backgroundColor}
        scope="column"
      />
      <ui.Generic.Menu.Item disabled={!ctx.canDeleteCol} onClick={onDelete}>
        {ja.table_handle.delete_column_menuitem}
      </ui.Generic.Menu.Item>
    </>
  );
}

function CellMenuItems({ editor, ctx }: { editor: VeyloEditor; ctx: TableCursorContext }) {
  const ui = useComponentsContext();
  const target = { blockId: ctx.blockId, rowIndex: ctx.rowIndex, colIndex: ctx.colIndex };
  const onSplit = useAction(() => splitActiveTableCell(editor, target));
  const onMergeRight = useAction(() => mergeTableNeighbor(editor, "right", target));
  const onMergeDown = useAction(() => mergeTableNeighbor(editor, "down", target));
  if (!ui) return null;
  return (
    <>
      <ui.Generic.Menu.Item disabled={!ctx.canSplitCell} onClick={onSplit}>
        {ja.table_handle.split_cell_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMergeRight} onClick={onMergeRight}>
        右のセルと結合
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item disabled={!ctx.canMergeDown} onClick={onMergeDown}>
        下のセルと結合
      </ui.Generic.Menu.Item>
      <ColorPickerButton />
    </>
  );
}

/** Desktop table row handle menu with non-drag reorder and safe-delete guards. */
export function EditorRowTableHandleMenu() {
  const { editor, ctx } = useRowHandleTarget();
  return (
    <TableHandleMenu orientation="row">
      {ctx ? <RowMenuItems editor={editor} ctx={ctx} /> : null}
    </TableHandleMenu>
  );
}

/** Desktop table column handle menu with non-drag reorder, width reset, and safe-delete guards. */
export function EditorColumnTableHandleMenu() {
  const { editor, ctx } = useHandleTarget();
  return (
    <TableHandleMenu orientation="column">
      {ctx ? <ColumnMenuItems editor={editor} ctx={ctx} /> : null}
    </TableHandleMenu>
  );
}

/** Desktop table cell menu with non-drag neighbor merge, split, and color controls. */
export function EditorTableCellMenu() {
  const { editor, ctx } = useHandleTarget();
  return <TableCellMenu>{ctx ? <CellMenuItems editor={editor} ctx={ctx} /> : null}</TableCellMenu>;
}
