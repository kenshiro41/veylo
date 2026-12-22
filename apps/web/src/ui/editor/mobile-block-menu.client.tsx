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
import { useState } from "react";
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
import { CalloutVariantSection } from "@/ui/editor/mobile-block-callout.client";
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
import {
  TableCopyStatusOutput,
  TableOperationsGroup,
  useTableCopyStatus,
} from "@/ui/editor/mobile-block-table.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

const preventAutoFocus = () => false;

const useMoveAction = (editor: VeyloEditor, direction: "up" | "down", blockId: string) => () =>
  moveEditorBlock(editor, direction, blockId);
const useNestAction = (editor: VeyloEditor) => () => nestEditorBlock(editor);
const useUnnestAction = (editor: VeyloEditor) => () => unnestEditorBlock(editor);
const useDuplicateAction = (editor: VeyloEditor, blockId: string) => () =>
  duplicateEditorBlock(editor, blockId);
const useDeleteAction = (editor: VeyloEditor, blockId: string) => () =>
  deleteEditorBlock(editor, blockId);
const useMenuOpenChange = (setExpanded: (next: ExpandedSection) => void) => (open: boolean) => {
  if (!open) setExpanded("none");
};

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
  const moveUp = useMoveAction(editor, "up", blockId);
  const moveDown = useMoveAction(editor, "down", blockId);
  const nest = useNestAction(editor);
  const unnest = useUnnestAction(editor);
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

function BlockTransformSections({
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
  const toggleTurnInto = useToggleMenuSection("turnInto", expanded, setExpanded);
  const toggleCalloutVariant = useToggleMenuSection("calloutVariant", expanded, setExpanded);
  const turnIntoItems = capabilities.canTurnInto ? getEditorBlockTypeSelectItems(editor) : [];
  return (
    <>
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
      {capabilities.isCallout ? (
        <CalloutVariantSection
          editor={editor}
          block={block}
          expanded={expanded === "calloutVariant"}
          preventFocusOnOpen={preventFocusOnOpen}
          onToggle={toggleCalloutVariant}
        />
      ) : null}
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
  const duplicate = useDuplicateAction(editor, block.id);
  const remove = useDeleteAction(editor, block.id);
  const toggleBlockColor = useToggleMenuSection("blockColor", expanded, setExpanded);
  const toggleMediaWidth = useToggleMenuSection("mediaWidth", expanded, setExpanded);
  const canResizeMedia = block.type === "image" || block.type === "video";

  return (
    <MenuGroup>
      <MenuGroupLabel className="bn-ak-group-label">ブロック操作</MenuGroupLabel>
      <BlockTransformSections
        editor={editor}
        block={block}
        capabilities={capabilities}
        expanded={expanded}
        setExpanded={setExpanded}
        preventFocusOnOpen={preventFocusOnOpen}
      />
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
  const preventFocusOnOpen = uiMode === "mobile";
  const [expanded, setExpanded] = useState<ExpandedSection>("none");
  const { copyStatus, announceCopyStatus } = useTableCopyStatus();
  const handleOpenChange = useMenuOpenChange(setExpanded);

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
    <>
      <TableCopyStatusOutput copyStatus={copyStatus} />
      <MenuProvider placement="top-end" setOpen={handleOpenChange}>
        <MenuButton
          aria-label="ブロック操作・その他の装飾"
          className="bn-ak-button bn-ak-secondary"
          onMouseDown={preventFocusOnTap}
          render={<ToolbarItem />}
        >
          <Icon name="moreHorizontal" size={16} />
        </MenuButton>
        <Menu
          unmountOnHide
          gutter={6}
          overflowPadding={8}
          className={`bn-ak-menu ${styles.mobileBlockMenu}`}
          autoFocusOnShow={preventFocusOnOpen ? preventAutoFocus : true}
          portal={portalElement !== null}
          portalElement={portalElement}
        >
          {snapshot.capabilities.isTable ? (
            <>
              <TableOperationsGroup
                editor={editor}
                expanded={expanded}
                setExpanded={setExpanded}
                preventFocusOnOpen={preventFocusOnOpen}
                onCopyStatus={announceCopyStatus}
              />
              <MenuSeparator className="bn-ak-separator" />
            </>
          ) : null}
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
    </>
  );
}
