import { SideMenuExtension } from "@blocknote/core/extensions";
import { ja } from "@blocknote/core/locales";
import {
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
import { openEditorInsertMenu, type VeyloEditor } from "@/ui/editor/editor-commands.client";
import {
  EditorColumnTableHandleMenu,
  EditorRowTableHandleMenu,
  EditorTableCellMenu,
} from "@/ui/editor/editor-table-menus.client";
import { Icon } from "@/ui/primitives/icon";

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
  const block = useExtensionState(SideMenuExtension, {
    editor,
    selector: (state) => state?.block,
  });
  const handleClick = useAddBlockClick(editor, block?.id);
  if (!ui || block === undefined) return null;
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
  block:
    | NonNullable<ReturnType<typeof useExtensionState<typeof SideMenuExtension>>>["block"]
    | undefined,
) {
  const handleOpenChange = (open: boolean) => {
    if (open) sideMenu.freezeMenu();
    else sideMenu.unfreezeMenu();
  };
  const handleDragStart = (event: DragEvent) => {
    if (block) sideMenu.blockDragStart(event, block);
  };
  return { handleOpenChange, handleDragStart };
}

function EditorDragHandleButton() {
  const ui = useComponentsContext();
  const portalElement = usePortalElement();
  const sideMenu = useExtension(SideMenuExtension);
  const block = useExtensionState(SideMenuExtension, {
    selector: (state) => state?.block,
  });
  const { handleOpenChange, handleDragStart } = useDragHandleHandlers(sideMenu, block);
  if (!ui || block === undefined) return null;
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
      <DragHandleMenu />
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
  const menu =
    props.orientation === "column" ? EditorColumnTableHandleMenu : EditorRowTableHandleMenu;
  return (
    <TableHandle {...props} tableHandleMenu={menu}>
      <Icon name="grip" size={14} />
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
