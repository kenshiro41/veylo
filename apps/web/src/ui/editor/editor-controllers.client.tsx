import { SideMenuExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
  BlockColorsItem,
  DragHandleMenu,
  ExtendButton,
  SideMenu,
  type SideMenuController,
  TableCellButton,
  TableHandle,
  useBlockNoteEditor,
  useComponentsContext,
  useExtension,
  useExtensionState,
  usePortalElement,
} from "@blocknote/react";
import type { ComponentProps, DragEvent, MouseEvent } from "react";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  getSelectedTopLevelBlocks,
} from "@/ui/editor/editor-block-actions.client";
import { openEditorInsertMenu, type VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  EditorColumnTableHandleMenu,
  EditorRowTableHandleMenu,
  EditorTableCellMenu,
} from "@/ui/editor/editor-table-menus.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-table.module.css";

const rotate90 = { transform: "rotate(90deg)" } as const;

function useAddBlockClick(editor: VeyloEditor, blockId: string | undefined) {
  return (event: MouseEvent) => {
    const origin = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    if (blockId) openEditorInsertMenu(editor, blockId, origin);
  };
}

function EditorAddBlockButton() {
  const ui = useComponentsContext();
  const editor: VeyloEditor = useBlockNoteEditor();
  const blockId = useExtensionState(SideMenuExtension, {
    editor,
    selector: (state) => state?.blockId,
  });
  const handleClick = useAddBlockClick(editor, blockId);
  if (!ui || blockId === undefined) return null;
  return (
    <ui.SideMenu.Button
      className="bn-button"
      label={ja.side_menu.add_block_label}
      onClick={handleClick}
    >
      <Icon name="plus" size={16} />
    </ui.SideMenu.Button>
  );
}

function useDragHandleHandlers(
  sideMenu: ReturnType<typeof useExtension<typeof SideMenuExtension>>,
  blockId: string | undefined,
) {
  const handleOpenChange = (open: boolean) => {
    if (open) sideMenu.freezeMenu();
    else sideMenu.unfreezeMenu();
  };
  const handleDragStart = (event: DragEvent) => {
    if (blockId) sideMenu.blockDragStart(event, blockId);
  };
  return { handleOpenChange, handleDragStart };
}

function useDragHandleMenuActions(editor: VeyloEditor, blockId: string) {
  const onDelete = () => deleteEditorBlock(editor, blockId);
  const onDuplicate = () => duplicateEditorBlock(editor, blockId);
  return { onDelete, onDuplicate };
}

function EditorDragHandleMenu({ blockId }: { blockId: string }) {
  const ui = useComponentsContext();
  const editor: VeyloEditor = useBlockNoteEditor();
  const { onDelete, onDuplicate } = useDragHandleMenuActions(editor, blockId);
  if (!ui) return null;
  const selected = getSelectedTopLevelBlocks(editor);
  const isBulk = selected.length > 1 && selected.some((block) => block.id === blockId);
  return (
    <DragHandleMenu>
      <ui.Generic.Menu.Item onClick={onDelete}>
        {isBulk ? `${selected.length}件のブロックを削除` : ja.drag_handle.delete_menuitem}
      </ui.Generic.Menu.Item>
      <ui.Generic.Menu.Item onClick={onDuplicate}>
        {isBulk ? `${selected.length}件のブロックを複製` : "複製"}
      </ui.Generic.Menu.Item>
      <BlockColorsItem>{ja.drag_handle.colors_menuitem}</BlockColorsItem>
    </DragHandleMenu>
  );
}

function EditorDragHandleButton() {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  const sideMenu = useExtension(SideMenuExtension);
  const blockId = useExtensionState(SideMenuExtension, {
    selector: (state) => state?.blockId,
  });
  const { handleOpenChange, handleDragStart } = useDragHandleHandlers(sideMenu, blockId);
  if (!ui || blockId === undefined) return null;
  return (
    <ui.Generic.Menu.Root
      onOpenChange={handleOpenChange}
      position="left"
      portalElement={portalElement}
    >
      <ui.Generic.Menu.Trigger>
        <ui.SideMenu.Button
          label={ja.side_menu.drag_handle_label}
          draggable
          onDragStart={handleDragStart}
          onDragEnd={sideMenu.blockDragEnd}
          className="bn-button"
        >
          <Icon name="grip" size={16} />
        </ui.SideMenu.Button>
      </ui.Generic.Menu.Trigger>
      <EditorDragHandleMenu blockId={blockId} />
    </ui.Generic.Menu.Root>
  );
}

/** Side menu using unified Veylo icons and non-mutating block insertion. */
export function EditorSideMenu() {
  return (
    <SideMenu>
      <EditorAddBlockButton />
      <EditorDragHandleButton />
    </SideMenu>
  );
}

export function EditorTableHandle(props: ComponentProps<typeof TableHandle>) {
  const isColumn = props.orientation === "column";
  const menu = isColumn ? EditorColumnTableHandleMenu : EditorRowTableHandleMenu;
  return (
    <TableHandle {...props} tableHandleMenu={menu}>
      <Icon name="grip" size={14} />
      <span className={styles.handleLabel}>{isColumn ? "列を操作" : "行を操作"}</span>
    </TableHandle>
  );
}

export function EditorTableCellHandle(props: ComponentProps<typeof TableCellButton>) {
  return (
    <TableCellButton {...props} tableCellMenu={EditorTableCellMenu}>
      <Icon name="chevron" size={14} style={rotate90} />
    </TableCellButton>
  );
}

export function EditorTableExtendButton(props: ComponentProps<typeof ExtendButton>) {
  return (
    <ExtendButton {...props}>
      <Icon name="plus" size={14} />
    </ExtendButton>
  );
}

type SideMenuFloatingOptions = NonNullable<
  ComponentProps<typeof SideMenuController>["floatingUIOptions"]
>;

export const sideMenuFloatingOptions: SideMenuFloatingOptions = {
  useTransitionStylesProps: { duration: 0 },
  useTransitionStatusProps: { duration: 0 },
  useFloatingOptions: {
    placement: "left",
    middleware: [
      {
        name: "blockContentCenter",
        fn: ({ elements, y }) => {
          const reference = elements.reference;
          const block = reference instanceof Element ? reference : reference.contextElement;
          const content = block?.querySelector(".bn-block-content");
          if (!block || !content) return {};
          const blockRect = block.getBoundingClientRect();
          const contentRect = content.getBoundingClientRect();
          return {
            y: y + (contentRect.top + contentRect.bottom - blockRect.top - blockRect.bottom) / 2,
          };
        },
      },
    ],
  },
  elementProps: { style: { zIndex: "var(--layer-editor-chrome)" } },
};

export const formattingToolbarFloatingOptions = {
  elementProps: { style: { zIndex: "calc(var(--layer-popover) - 2)" } },
};

export const linkToolbarFloatingOptions = {
  elementProps: { style: { zIndex: "calc(var(--layer-popover) - 2)" } },
};

export const filePanelFloatingOptions = {
  focusManagerProps: { disabled: false, modal: false, returnFocus: false },
  elementProps: { style: { zIndex: "var(--layer-popover)" } },
};

export const emojiPickerFloatingOptions = {
  elementProps: { style: { zIndex: "var(--layer-popover)" } },
};
