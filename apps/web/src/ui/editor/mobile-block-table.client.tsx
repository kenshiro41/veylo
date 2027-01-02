import { MenuGroup, MenuGroupLabel } from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import { useEditorState } from "@blocknote/react";
import { useEffect, useRef, useState } from "react";
import type { BlockColor } from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  type TableCursorContext,
  addTableColumn,
  addTableRow,
  copyTableAsTsv,
  deleteTableColumn,
  deleteTableRow,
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
import { ColorPickerSubList } from "@/ui/editor/mobile-block-colors.client";
import {
  ActionItem,
  type ExpandedSection,
  SectionToggleItem,
  useToggleMenuSection,
} from "@/ui/editor/mobile-block-menu-sections.client";
import { Icon } from "@/ui/primitives/icon";
import mobileStyles from "@/ui/editor/editor-mobile.module.css";
import themeStyles from "@/ui/editor/editor-theme.module.css";

function useAction(run: () => void) {
  return () => {
    run();
  };
}

function RowActions({
  editor,
  ctx,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  ctx: TableCursorContext;
  preventFocusOnOpen: boolean;
}) {
  const onAddAbove = useAction(() => addTableRow(editor, "above"));
  const onAddBelow = useAction(() => addTableRow(editor, "below"));
  const onMoveUp = useAction(() => moveTableRow(editor, "up"));
  const onMoveDown = useAction(() => moveTableRow(editor, "down"));
  const onDelete = useAction(() => deleteTableRow(editor));
  return (
    <>
      <ActionItem
        icon={<Icon name="plus" size={16} />}
        label={ja.table_handle.add_above_menuitem}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onAddAbove}
      />
      <ActionItem
        icon={<Icon name="plus" size={16} />}
        label={ja.table_handle.add_below_menuitem}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onAddBelow}
      />
      <ActionItem
        icon={<Icon name="up" size={16} />}
        label="行を上へ移動"
        disabled={!ctx.canMoveRowUp}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMoveUp}
      />
      <ActionItem
        icon={<Icon name="down" size={16} />}
        label="行を下へ移動"
        disabled={!ctx.canMoveRowDown}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMoveDown}
      />
      <ActionItem
        icon={<Icon name="trash" size={16} />}
        label={ja.table_handle.delete_row_menuitem}
        danger={ctx.canDeleteRow}
        disabled={!ctx.canDeleteRow}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onDelete}
      />
    </>
  );
}

function ColumnActions({
  editor,
  ctx,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  ctx: TableCursorContext;
  preventFocusOnOpen: boolean;
}) {
  const onAddLeft = useAction(() => addTableColumn(editor, "left"));
  const onAddRight = useAction(() => addTableColumn(editor, "right"));
  const onMoveLeft = useAction(() => moveTableColumn(editor, "left"));
  const onMoveRight = useAction(() => moveTableColumn(editor, "right"));
  const onDelete = useAction(() => deleteTableColumn(editor));
  return (
    <>
      <ActionItem
        icon={<Icon name="plus" size={16} />}
        label={ja.table_handle.add_left_menuitem}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onAddLeft}
      />
      <ActionItem
        icon={<Icon name="plus" size={16} />}
        label={ja.table_handle.add_right_menuitem}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onAddRight}
      />
      <ActionItem
        icon={<Icon name="arrowLeft" size={16} />}
        label="列を左へ移動"
        disabled={!ctx.canMoveColLeft}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMoveLeft}
      />
      <ActionItem
        icon={<Icon name="arrow" size={16} />}
        label="列を右へ移動"
        disabled={!ctx.canMoveColRight}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMoveRight}
      />
      <ActionItem
        icon={<Icon name="trash" size={16} />}
        label={ja.table_handle.delete_column_menuitem}
        danger={ctx.canDeleteCol}
        disabled={!ctx.canDeleteCol}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onDelete}
      />
    </>
  );
}

function MergeHeaderActions({
  editor,
  ctx,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  ctx: TableCursorContext;
  preventFocusOnOpen: boolean;
}) {
  const onHeaderRow = useAction(() => toggleTableHeader(editor, "row"));
  const onHeaderCol = useAction(() => toggleTableHeader(editor, "column"));
  const onMergeSelection = useAction(() => mergeTableSelection(editor));
  const onMergeRight = useAction(() => mergeTableNeighbor(editor, "right"));
  const onMergeDown = useAction(() => mergeTableNeighbor(editor, "down"));
  const onSplit = useAction(() => splitActiveTableCell(editor));
  return (
    <>
      <ActionItem
        icon={<Icon name="table" size={16} />}
        label={ja.drag_handle.header_row_menuitem}
        selected={ctx.hasHeaderRow}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onHeaderRow}
      />
      <ActionItem
        icon={<Icon name="table" size={16} />}
        label={ja.drag_handle.header_column_menuitem}
        selected={ctx.hasHeaderCol}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onHeaderCol}
      />
      {ctx.canMergeSelection ? (
        <ActionItem
          icon={<Icon name="mergeCells" size={16} />}
          label="選択セルを結合"
          preventFocusOnOpen={preventFocusOnOpen}
          onClick={onMergeSelection}
        />
      ) : null}
      <ActionItem
        icon={<Icon name="mergeCells" size={16} />}
        label="右のセルと結合"
        disabled={!ctx.canMergeRight}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMergeRight}
      />
      <ActionItem
        icon={<Icon name="mergeCells" size={16} />}
        label="下のセルと結合"
        disabled={!ctx.canMergeDown}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onMergeDown}
      />
      <ActionItem
        icon={<Icon name="splitCells" size={16} />}
        label={ja.table_handle.split_cell_menuitem}
        disabled={!ctx.canSplitCell}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onSplit}
      />
    </>
  );
}

function usePickCellColor(editor: VeyloEditor) {
  return (kind: "text" | "background", color: BlockColor) => {
    setTableCellColor(editor, { kind, color, scope: "cell" });
  };
}

/** Manages transient screen-reader status text for table TSV copy actions. */
export function useTableCopyStatus() {
  const [copyStatus, setCopyStatus] = useState("");
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = undefined;
    };
  }, []);

  const announceCopyStatus = (message: string) => {
    if (!mountedRef.current) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    setCopyStatus(message);
    timerRef.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setCopyStatus("");
      timerRef.current = undefined;
    }, 2000);
  };

  return { copyStatus, announceCopyStatus };
}

/** Live region announcing table TSV copy outcomes, displayed as a brief toast above the compact dock. */
export function TableCopyStatusOutput({ copyStatus }: { copyStatus: string }) {
  return (
    <output
      aria-live="polite"
      aria-atomic="true"
      data-table-copy-status="true"
      className={copyStatus ? mobileStyles.copyStatusToast : themeStyles.srOnly}
    >
      {copyStatus}
    </output>
  );
}

/** Tap-accessible table row, column, header, merge/split, color, and TSV menu group. */
export function TableOperationsGroup({
  editor,
  expanded,
  setExpanded,
  preventFocusOnOpen,
  onCopyStatus,
}: {
  editor: VeyloEditor;
  expanded: ExpandedSection;
  setExpanded: (next: ExpandedSection) => void;
  preventFocusOnOpen: boolean;
  onCopyStatus: (message: string) => void;
}) {
  const toggleColor = useToggleMenuSection("tableCellColor", expanded, setExpanded);
  const onPickColor = usePickCellColor(editor);
  const onResetWidths = useAction(() => resetActiveTableColumnWidths(editor));
  const onCopyTsv = useAction(() => {
    const reportError = () => onCopyStatus("表をコピーできませんでした");
    copyTableAsTsv(editor).then((copied) => {
      if (copied) onCopyStatus("表をTSV形式でコピーしました");
      else reportError();
      return;
    }, reportError);
  });
  const ctx = useEditorState({
    editor,
    selector: () => getTableCursorContext(editor),
  });
  if (!ctx) return null;

  return (
    <MenuGroup>
      <MenuGroupLabel className="bn-ak-group-label">表の操作</MenuGroupLabel>
      <RowActions editor={editor} ctx={ctx} preventFocusOnOpen={preventFocusOnOpen} />
      <ColumnActions editor={editor} ctx={ctx} preventFocusOnOpen={preventFocusOnOpen} />
      <MergeHeaderActions editor={editor} ctx={ctx} preventFocusOnOpen={preventFocusOnOpen} />
      <SectionToggleItem
        iconName="palette"
        label="セルの色"
        expanded={expanded === "tableCellColor"}
        preventFocusOnOpen={preventFocusOnOpen}
        onToggle={toggleColor}
      />
      {expanded === "tableCellColor" ? (
        <ColorPickerSubList
          editor={editor}
          activeText={ctx.cell.props.textColor}
          activeBg={ctx.cell.props.backgroundColor}
          preventFocusOnOpen={preventFocusOnOpen}
          onPickColor={onPickColor}
        />
      ) : null}
      {ctx.hasCustomWidths ? (
        <ActionItem
          icon={<Icon name="order" size={16} />}
          label="列幅を均等化"
          preventFocusOnOpen={preventFocusOnOpen}
          onClick={onResetWidths}
        />
      ) : null}
      <ActionItem
        icon={<Icon name="copy" size={16} />}
        label="表をコピー（TSV）"
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={onCopyTsv}
      />
    </MenuGroup>
  );
}
