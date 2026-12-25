import {
  BasicTextStyleButton,
  ColorStyleButton,
  CreateLinkButton,
  useComponentsContext,
} from "@blocknote/react";
import type { ReactNode } from "react";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { addTableColumn, addTableRow } from "@/ui/editor/editor-table-actions.client";
import { MobileBlockActionsMenu } from "@/ui/editor/mobile-block-menu.client";
import { Icon } from "@/ui/primitives/icon";

function useAddRowAction(editor: VeyloEditor) {
  return () => {
    addTableRow(editor, "below");
  };
}

function useAddColumnAction(editor: VeyloEditor) {
  return () => {
    addTableColumn(editor, "right");
  };
}

/** Compact dock quick actions for inserting a row or column without drag handles. */
function TableAddButtons({ editor }: { editor: VeyloEditor }) {
  const ui = useComponentsContext();
  const onAddRow = useAddRowAction(editor);
  const onAddColumn = useAddColumnAction(editor);
  if (!ui) return null;
  return (
    <>
      <ui.FormattingToolbar.Button
        label="下に行を追加"
        mainTooltip="下に行を追加"
        icon={<Icon name="rowAdd" size={16} />}
        onClick={onAddRow}
      />
      <ui.FormattingToolbar.Button
        label="右に列を追加"
        mainTooltip="右に列を追加"
        icon={<Icon name="colAdd" size={16} />}
        onClick={onAddColumn}
      />
    </>
  );
}

/** Compact toolbar layout shown while editing inside a table cell without selection. */
export function TableEditingToolbarItems({
  editor,
  wide,
  addBlockButton,
  historyButtons,
}: {
  editor: VeyloEditor;
  wide: boolean;
  addBlockButton: ReactNode;
  historyButtons: ReactNode;
}) {
  if (wide) {
    return (
      <>
        {addBlockButton}
        {historyButtons}
        <TableAddButtons editor={editor} />
        <BasicTextStyleButton basicTextStyle="bold" />
        <BasicTextStyleButton basicTextStyle="italic" />
        <ColorStyleButton />
        <CreateLinkButton />
        <MobileBlockActionsMenu showFormatting />
      </>
    );
  }
  return (
    <>
      {historyButtons}
      <TableAddButtons editor={editor} />
      <BasicTextStyleButton basicTextStyle="bold" />
      <MobileBlockActionsMenu showFormatting />
    </>
  );
}
