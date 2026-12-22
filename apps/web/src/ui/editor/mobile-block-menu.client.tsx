import {
  Menu,
  MenuButton,
  MenuGroup,
  MenuGroupLabel,
  MenuProvider,
  MenuSeparator,
  ToolbarItem,
} from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import {
  preventFocusOnTap,
  useBlockNoteEditor,
  useEditorState,
  usePortalElement,
  useUIMode,
} from "@blocknote/react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
  useRef,
  useState,
} from "react";
import {
  deleteEditorBlock,
  duplicateEditorBlock,
  getBlockActionCapabilities,
  moveEditorBlock,
  nestEditorBlock,
  unnestEditorBlock,
  type VeyloBlock,
} from "@/ui/editor/editor-block-actions.client";
import {
  getEditorBlockTypeSelectItems,
  type VeyloEditor,
} from "@/ui/editor/editor-commands.client";
import { ColorPickerSubList } from "@/ui/editor/mobile-block-colors.client";
import {
  ActionItem,
  AlignmentItems,
  BasicStyleItems,
  type ExpandedSection,
  MediaWidthSection,
  SectionToggleItem,
  TurnIntoSection,
  useToggleMenuSection,
} from "@/ui/editor/mobile-block-menu-sections.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

const MENU_TRIGGER_KEYS = new Set(["Enter", " ", "ArrowDown", "ArrowUp"]);

function useBlockActions(editor: VeyloEditor, blockId: string) {
  return {
    moveUp: () => moveEditorBlock(editor, "up", blockId),
    moveDown: () => moveEditorBlock(editor, "down", blockId),
    nest: () => nestEditorBlock(editor, blockId),
    unnest: () => unnestEditorBlock(editor, blockId),
    duplicate: () => duplicateEditorBlock(editor, blockId),
    remove: () => deleteEditorBlock(editor, blockId),
  };
}

function useMenuTriggerHandlers(
  setOpenedByKeyboard: (next: boolean) => void,
  openedByKeyboardRef: RefObject<boolean>,
) {
  return {
    handleTriggerPointerDown: () => {
      openedByKeyboardRef.current = false;
      setOpenedByKeyboard(false);
    },
    handleTriggerMouseDown: (event: ReactMouseEvent<HTMLButtonElement>) => {
      openedByKeyboardRef.current = false;
      setOpenedByKeyboard(false);
      preventFocusOnTap(event);
    },
    handleTriggerKeyDown: (event: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (MENU_TRIGGER_KEYS.has(event.key)) {
        openedByKeyboardRef.current = true;
        setOpenedByKeyboard(true);
      }
    },
    handleTriggerClick: (event: ReactMouseEvent<HTMLButtonElement>) => {
      if (event.detail === 0) {
        openedByKeyboardRef.current = true;
        setOpenedByKeyboard(true);
      }
    },
  };
}

function useMenuAutoFocus(uiMode: string, openedByKeyboardRef: RefObject<boolean>) {
  return (element: HTMLElement | null) =>
    uiMode !== "mobile" ||
    openedByKeyboardRef.current ||
    element?.getAttribute("role") === "menuitem";
}

function useMenuOpenChange(
  setExpanded: (next: ExpandedSection) => void,
  setOpenedByKeyboard: (next: boolean) => void,
  openedByKeyboardRef: RefObject<boolean>,
) {
  return (open: boolean) => {
    if (!open) {
      openedByKeyboardRef.current = false;
      setExpanded("none");
      setOpenedByKeyboard(false);
    }
  };
}

function InlineStyleGroup({
  editor,
  blockId,
  activeStyles,
  expanded,
  setExpanded,
  preventFocusOnOpen,
  supportsTextAlign,
  currentAlign,
}: {
  editor: VeyloEditor;
  blockId: string;
  activeStyles: Record<string, unknown>;
  expanded: ExpandedSection;
  setExpanded: (next: ExpandedSection) => void;
  preventFocusOnOpen: boolean;
  supportsTextAlign: boolean;
  currentAlign: string;
}) {
  const toggleColor = useToggleMenuSection("textColor", expanded, setExpanded);
  const activeText =
    typeof activeStyles.textColor === "string" ? activeStyles.textColor : "default";
  const activeBg =
    typeof activeStyles.backgroundColor === "string" ? activeStyles.backgroundColor : "default";

  return (
    <MenuGroup>
      <MenuGroupLabel className="bn-ak-group-label">装飾</MenuGroupLabel>
      <BasicStyleItems
        editor={editor}
        activeStyles={activeStyles}
        preventFocusOnOpen={preventFocusOnOpen}
      />
      <SectionToggleItem
        iconName="palette"
        label={ja.formatting_toolbar.colors.tooltip}
        expanded={expanded === "textColor"}
        preventFocusOnOpen={preventFocusOnOpen}
        onToggle={toggleColor}
      />
      {expanded === "textColor" ? (
        <ColorPickerSubList
          editor={editor}
          activeText={activeText}
          activeBg={activeBg}
          preventFocusOnOpen={preventFocusOnOpen}
        />
      ) : null}
      {supportsTextAlign ? (
        <AlignmentItems
          editor={editor}
          blockId={blockId}
          currentAlign={currentAlign}
          preventFocusOnOpen={preventFocusOnOpen}
        />
      ) : null}
    </MenuGroup>
  );
}

function BlockColorSection({
  editor,
  block,
  expanded,
  preventFocusOnOpen,
  onToggle,
}: {
  editor: VeyloEditor;
  block: VeyloBlock;
  expanded: boolean;
  preventFocusOnOpen: boolean;
  onToggle: () => void;
}) {
  const props: Record<string, unknown> = block.props;
  const activeText = typeof props.textColor === "string" ? props.textColor : undefined;
  const activeBg = typeof props.backgroundColor === "string" ? props.backgroundColor : undefined;

  return (
    <>
      <SectionToggleItem
        iconName="palette"
        label={ja.drag_handle.colors_menuitem}
        expanded={expanded}
        preventFocusOnOpen={preventFocusOnOpen}
        onToggle={onToggle}
      />
      {expanded ? (
        <ColorPickerSubList
          editor={editor}
          blockId={block.id}
          activeText={activeText}
          activeBg={activeBg}
          preventFocusOnOpen={preventFocusOnOpen}
        />
      ) : null}
    </>
  );
}

function ReorderIndentItems({
  editor,
  blockId,
  capabilities,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  blockId: string;
  capabilities: ReturnType<typeof getBlockActionCapabilities>;
  preventFocusOnOpen: boolean;
}) {
  const { moveUp, moveDown, nest, unnest } = useBlockActions(editor, blockId);
  return (
    <>
      <ActionItem
        icon={<Icon name="up" size={16} />}
        label="上へ移動"
        disabled={!capabilities.canMoveUp}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={moveUp}
      />
      <ActionItem
        icon={<Icon name="down" size={16} />}
        label="下へ移動"
        disabled={!capabilities.canMoveDown}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={moveDown}
      />
      <ActionItem
        icon={<Icon name="indent" size={16} />}
        label={ja.formatting_toolbar.nest.tooltip}
        disabled={!capabilities.canNest}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={nest}
      />
      <ActionItem
        icon={<Icon name="outdent" size={16} />}
        label={ja.formatting_toolbar.unnest.tooltip}
        disabled={!capabilities.canUnnest}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={unnest}
      />
    </>
  );
}

function BlockOperationsGroup({
  editor,
  block,
  capabilities,
  expanded,
  setExpanded,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  block: VeyloBlock;
  capabilities: ReturnType<typeof getBlockActionCapabilities>;
  expanded: ExpandedSection;
  setExpanded: (next: ExpandedSection) => void;
  preventFocusOnOpen: boolean;
}) {
  const { duplicate, remove } = useBlockActions(editor, block.id);
  const toggleTurnInto = useToggleMenuSection("turnInto", expanded, setExpanded);
  const toggleBlockColor = useToggleMenuSection("blockColor", expanded, setExpanded);
  const toggleMediaWidth = useToggleMenuSection("mediaWidth", expanded, setExpanded);
  const turnIntoItems = capabilities.canTurnInto ? getEditorBlockTypeSelectItems(editor) : [];
  const canResizeMedia = block.type === "image" || block.type === "video";

  return (
    <MenuGroup>
      <MenuGroupLabel className="bn-ak-group-label">ブロック操作</MenuGroupLabel>
      {capabilities.canTurnInto ? (
        <TurnIntoSection
          editor={editor}
          block={block}
          items={turnIntoItems}
          expanded={expanded === "turnInto"}
          preventFocusOnOpen={preventFocusOnOpen}
          onToggle={toggleTurnInto}
        />
      ) : null}
      <ReorderIndentItems
        editor={editor}
        blockId={block.id}
        capabilities={capabilities}
        preventFocusOnOpen={preventFocusOnOpen}
      />
      <ActionItem
        icon={<Icon name="copy" size={16} />}
        label="複製"
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={duplicate}
      />
      {canResizeMedia ? (
        <MediaWidthSection
          editor={editor}
          blockId={block.id}
          expanded={expanded === "mediaWidth"}
          preventFocusOnOpen={preventFocusOnOpen}
          onToggle={toggleMediaWidth}
        />
      ) : null}
      {capabilities.canChangeColor ? (
        <BlockColorSection
          editor={editor}
          block={block}
          expanded={expanded === "blockColor"}
          preventFocusOnOpen={preventFocusOnOpen}
          onToggle={toggleBlockColor}
        />
      ) : null}
      <MenuSeparator className="bn-ak-separator" />
      <ActionItem
        icon={<Icon name="trash" size={16} />}
        label={ja.drag_handle.delete_menuitem}
        danger
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={remove}
      />
    </MenuGroup>
  );
}

/** Tap-accessible block operations and formatting overflow menu for compact viewports. */
export function MobileBlockActionsMenu({ showFormatting }: { showFormatting: boolean }) {
  const editor: VeyloEditor = useBlockNoteEditor();
  const portalElement = usePortalElement();
  const uiMode = useUIMode();
  const [openedByKeyboard, setOpenedByKeyboard] = useState(false);
  const openedByKeyboardRef = useRef(false);
  const preventFocusOnOpen = uiMode === "mobile" && !openedByKeyboard;
  const [expanded, setExpanded] = useState<ExpandedSection>("none");
  const handleOpenChange = useMenuOpenChange(setExpanded, setOpenedByKeyboard, openedByKeyboardRef);
  const autoFocusOnShow = useMenuAutoFocus(uiMode, openedByKeyboardRef);
  const {
    handleTriggerPointerDown,
    handleTriggerMouseDown,
    handleTriggerKeyDown,
    handleTriggerClick,
  } = useMenuTriggerHandlers(setOpenedByKeyboard, openedByKeyboardRef);

  const snapshot = useEditorState({
    editor,
    selector: () => ({
      capabilities: getBlockActionCapabilities(editor),
      activeStyles: editor.getActiveStyles(),
    }),
  });

  const block = snapshot.capabilities.block;
  if (!block) return null;
  const props: Record<string, unknown> = block.props;
  const currentAlign = typeof props.textAlignment === "string" ? props.textAlignment : "left";

  return (
    <MenuProvider placement="top-end" setOpen={handleOpenChange}>
      <MenuButton
        aria-label="ブロック操作・その他の装飾"
        className="bn-ak-button bn-ak-secondary"
        onPointerDown={handleTriggerPointerDown}
        onMouseDown={handleTriggerMouseDown}
        onKeyDownCapture={handleTriggerKeyDown}
        onClick={handleTriggerClick}
        render={<ToolbarItem />}
      >
        <Icon name="moreHorizontal" size={16} />
      </MenuButton>
      <Menu
        unmountOnHide
        gutter={6}
        overflowPadding={8}
        className={`bn-ak-menu ${styles.mobileBlockMenu}`}
        autoFocusOnShow={autoFocusOnShow}
        portal={portalElement !== null}
        portalElement={portalElement}
      >
        {showFormatting && snapshot.capabilities.supportsInlineStyles ? (
          <>
            <InlineStyleGroup
              editor={editor}
              blockId={block.id}
              activeStyles={snapshot.activeStyles}
              expanded={expanded}
              setExpanded={setExpanded}
              preventFocusOnOpen={preventFocusOnOpen}
              supportsTextAlign={snapshot.capabilities.supportsTextAlign}
              currentAlign={currentAlign}
            />
            <MenuSeparator className="bn-ak-separator" />
          </>
        ) : null}
        <BlockOperationsGroup
          editor={editor}
          block={block}
          capabilities={snapshot.capabilities}
          expanded={expanded}
          setExpanded={setExpanded}
          preventFocusOnOpen={preventFocusOnOpen}
        />
      </Menu>
    </MenuProvider>
  );
}
