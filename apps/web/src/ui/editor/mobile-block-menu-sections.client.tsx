import { MenuItem } from "@ariakit/react";
import { ja } from "@blocknote/core/locales";
import { type BlockTypeSelectItem, preventFocusOnTap } from "@blocknote/react";
import type { ReactNode } from "react";
import {
  type BlockColor,
  setBlockColor,
  setBlockTextAlignment,
  turnBlockInto,
  type VeyloBlock,
} from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { Icon, type IconName } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor.module.css";

export const BLOCK_COLORS: readonly BlockColor[] = [
  "default",
  "gray",
  "brown",
  "red",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
];

export type ExpandedSection = "none" | "turnInto" | "textColor" | "blockColor";

const chevronStyle = { marginInlineStart: "auto", transform: "rotate(90deg)" } as const;
const chevronClosedStyle = { marginInlineStart: "auto" } as const;
const trailingCheckStyle = { marginInlineStart: "auto" } as const;

export function useToggleMenuSection(
  section: ExpandedSection,
  expanded: ExpandedSection,
  setExpanded: (next: ExpandedSection) => void,
) {
  return () => setExpanded(expanded === section ? "none" : section);
}

export function ActionItem({
  icon,
  label,
  disabled,
  selected,
  danger,
  preventFocusOnOpen,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  disabled?: boolean;
  selected?: boolean;
  danger?: boolean;
  preventFocusOnOpen: boolean;
  onClick: () => void;
}) {
  return (
    <MenuItem
      className={danger ? `bn-ak-menu-item ${styles.dangerItem}` : "bn-ak-menu-item"}
      disabled={disabled}
      focusOnHover={!preventFocusOnOpen}
      onMouseDown={preventFocusOnTap}
      onClick={onClick}
    >
      {icon}
      <span className={styles.mobileMenuLabel}>{label}</span>
      {selected ? <Icon name="check" size={14} style={trailingCheckStyle} /> : null}
    </MenuItem>
  );
}

export function SectionToggleItem({
  iconName,
  label,
  expanded,
  preventFocusOnOpen,
  onToggle,
}: {
  iconName: IconName;
  label: string;
  expanded: boolean;
  preventFocusOnOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <MenuItem
      className="bn-ak-menu-item"
      aria-expanded={expanded}
      hideOnClick={false}
      focusOnHover={!preventFocusOnOpen}
      onMouseDown={preventFocusOnTap}
      onClick={onToggle}
    >
      <Icon name={iconName} size={16} />
      <span className={styles.mobileMenuLabel}>{label}</span>
      <Icon name="chevron" size={14} style={expanded ? chevronStyle : chevronClosedStyle} />
    </MenuItem>
  );
}

function matchesBlockType(block: VeyloBlock, item: BlockTypeSelectItem): boolean {
  if (block.type !== item.type) return false;
  const props: Record<string, unknown> = block.props;
  return Object.entries(item.props ?? {}).every(([key, value]) => props[key] === value);
}

function useTurnIntoAction(editor: VeyloEditor, blockId: string, item: BlockTypeSelectItem) {
  return () => {
    turnBlockInto(editor, blockId, item);
  };
}

function TurnIntoItem({
  editor,
  block,
  item,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  block: VeyloBlock;
  item: BlockTypeSelectItem;
  preventFocusOnOpen: boolean;
}) {
  const ItemIcon = item.icon;
  const handleSelect = useTurnIntoAction(editor, block.id, item);
  return (
    <ActionItem
      icon={<ItemIcon size={16} />}
      label={item.name}
      selected={matchesBlockType(block, item)}
      preventFocusOnOpen={preventFocusOnOpen}
      onClick={handleSelect}
    />
  );
}

export function TurnIntoSection({
  editor,
  block,
  items,
  expanded,
  preventFocusOnOpen,
  onToggle,
}: {
  editor: VeyloEditor;
  block: VeyloBlock;
  items: readonly BlockTypeSelectItem[];
  expanded: boolean;
  preventFocusOnOpen: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <SectionToggleItem
        iconName="text"
        label="種類を変更"
        expanded={expanded}
        preventFocusOnOpen={preventFocusOnOpen}
        onToggle={onToggle}
      />
      {expanded ? (
        <div className={styles.mobileMenuSubList}>
          {items.map((item) => (
            <TurnIntoItem
              key={`${item.type}-${item.name}`}
              editor={editor}
              block={block}
              item={item}
              preventFocusOnOpen={preventFocusOnOpen}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

function ColorOptionItem({
  label,
  textColor,
  backgroundColor,
  selected,
  preventFocusOnOpen,
  onClick,
}: {
  label: string;
  textColor?: BlockColor;
  backgroundColor?: BlockColor;
  selected: boolean;
  preventFocusOnOpen: boolean;
  onClick: () => void;
}) {
  return (
    <ActionItem
      icon={
        <span
          className={`bn-color-icon ${styles.colorIconBox}`}
          data-text-color={textColor ?? "default"}
          data-background-color={backgroundColor ?? "default"}
          aria-hidden="true"
        >
          A
        </span>
      }
      label={label}
      selected={selected}
      preventFocusOnOpen={preventFocusOnOpen}
      onClick={onClick}
    />
  );
}

function useTextColorAction(editor: VeyloEditor, color: BlockColor, kind: "text" | "background") {
  return () => {
    editor.focus();
    if (kind === "text") {
      if (color === "default") editor.removeStyles({ textColor: color });
      else editor.addStyles({ textColor: color });
      return;
    }
    if (color === "default") editor.removeStyles({ backgroundColor: color });
    else editor.addStyles({ backgroundColor: color });
  };
}

function useBlockColorAction(
  editor: VeyloEditor,
  blockId: string,
  color: BlockColor,
  kind: "text" | "background",
) {
  return () => {
    setBlockColor(editor, blockId, kind, color);
  };
}

function ColorChoiceItem({
  editor,
  blockId,
  color,
  kind,
  activeColor,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  blockId?: string;
  color: BlockColor;
  kind: "text" | "background";
  activeColor: string;
  preventFocusOnOpen: boolean;
}) {
  const onStyle = useTextColorAction(editor, color, kind);
  const onBlock = useBlockColorAction(editor, blockId ?? "", color, kind);
  const title = kind === "text" ? ja.color_picker.text_title : ja.color_picker.background_title;
  return (
    <ColorOptionItem
      label={`${title}: ${ja.color_picker.colors[color]}`}
      textColor={kind === "text" ? color : undefined}
      backgroundColor={kind === "background" ? color : undefined}
      selected={activeColor === color}
      preventFocusOnOpen={preventFocusOnOpen}
      onClick={blockId ? onBlock : onStyle}
    />
  );
}

export function ColorPickerSubList({
  editor,
  blockId,
  activeText,
  activeBg,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  blockId?: string;
  activeText?: string;
  activeBg?: string;
  preventFocusOnOpen: boolean;
}) {
  return (
    <div className={styles.mobileMenuSubList}>
      {activeText !== undefined
        ? BLOCK_COLORS.map((color) => (
            <ColorChoiceItem
              key={`text-${color}`}
              editor={editor}
              blockId={blockId}
              color={color}
              kind="text"
              activeColor={activeText}
              preventFocusOnOpen={preventFocusOnOpen}
            />
          ))
        : null}
      {activeBg !== undefined
        ? BLOCK_COLORS.map((color) => (
            <ColorChoiceItem
              key={`bg-${color}`}
              editor={editor}
              blockId={blockId}
              color={color}
              kind="background"
              activeColor={activeBg}
              preventFocusOnOpen={preventFocusOnOpen}
            />
          ))
        : null}
    </div>
  );
}

function useStyleAction(editor: VeyloEditor, style: "italic" | "underline" | "strike" | "code") {
  return () => {
    editor.focus();
    editor.toggleStyles({ [style]: true });
  };
}

function useAlignAction(
  editor: VeyloEditor,
  alignment: "left" | "center" | "right",
  blockId: string,
) {
  return () => {
    setBlockTextAlignment(editor, alignment, blockId);
  };
}

export function BasicStyleItems({
  editor,
  activeStyles,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  activeStyles: Record<string, unknown>;
  preventFocusOnOpen: boolean;
}) {
  const toggleItalic = useStyleAction(editor, "italic");
  const toggleUnderline = useStyleAction(editor, "underline");
  const toggleStrike = useStyleAction(editor, "strike");
  const toggleCode = useStyleAction(editor, "code");
  return (
    <>
      <ActionItem
        icon={<Icon name="italic" size={16} />}
        label={ja.formatting_toolbar.italic.tooltip}
        selected={Boolean(activeStyles.italic)}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={toggleItalic}
      />
      <ActionItem
        icon={<Icon name="underline" size={16} />}
        label={ja.formatting_toolbar.underline.tooltip}
        selected={Boolean(activeStyles.underline)}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={toggleUnderline}
      />
      <ActionItem
        icon={<Icon name="strike" size={16} />}
        label={ja.formatting_toolbar.strike.tooltip}
        selected={Boolean(activeStyles.strike)}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={toggleStrike}
      />
      <ActionItem
        icon={<Icon name="inlineCode" size={16} />}
        label={ja.formatting_toolbar.code.tooltip}
        selected={Boolean(activeStyles.code)}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={toggleCode}
      />
    </>
  );
}

export function AlignmentItems({
  editor,
  blockId,
  currentAlign,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  blockId: string;
  currentAlign: string;
  preventFocusOnOpen: boolean;
}) {
  const alignLeft = useAlignAction(editor, "left", blockId);
  const alignCenter = useAlignAction(editor, "center", blockId);
  const alignRight = useAlignAction(editor, "right", blockId);
  return (
    <>
      <ActionItem
        icon={<Icon name="alignLeft" size={16} />}
        label={ja.formatting_toolbar.align_left.tooltip}
        selected={currentAlign === "left"}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={alignLeft}
      />
      <ActionItem
        icon={<Icon name="alignCenter" size={16} />}
        label={ja.formatting_toolbar.align_center.tooltip}
        selected={currentAlign === "center"}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={alignCenter}
      />
      <ActionItem
        icon={<Icon name="alignRight" size={16} />}
        label={ja.formatting_toolbar.align_right.tooltip}
        selected={currentAlign === "right"}
        preventFocusOnOpen={preventFocusOnOpen}
        onClick={alignRight}
      />
    </>
  );
}
