import { ja } from "@blocknote/core/locales";
import {
  type BlockColor,
  setBlockColor,
  type VeyloBlock,
} from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { ActionItem, SectionToggleItem } from "@/ui/editor/mobile-block-menu-sections.client";
import styles from "@/ui/editor/editor-mobile.module.css";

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
  onPickColor,
}: {
  editor: VeyloEditor;
  blockId?: string;
  color: BlockColor;
  kind: "text" | "background";
  activeColor: string;
  preventFocusOnOpen: boolean;
  onPickColor?: (kind: "text" | "background", color: BlockColor) => void;
}) {
  const onStyle = useTextColorAction(editor, color, kind);
  const onBlock = useBlockColorAction(editor, blockId ?? "", color, kind);
  const onCustom = () => {
    onPickColor?.(kind, color);
  };
  const title = kind === "text" ? ja.color_picker.text_title : ja.color_picker.background_title;
  return (
    <ColorOptionItem
      label={`${title}: ${ja.color_picker.colors[color]}`}
      textColor={kind === "text" ? color : undefined}
      backgroundColor={kind === "background" ? color : undefined}
      selected={activeColor === color}
      preventFocusOnOpen={preventFocusOnOpen}
      onClick={onPickColor ? onCustom : blockId ? onBlock : onStyle}
    />
  );
}

/** Inline text/background color picker sublist for compact block action menus. */
export function ColorPickerSubList({
  editor,
  blockId,
  activeText,
  activeBg,
  preventFocusOnOpen,
  onPickColor,
}: {
  editor: VeyloEditor;
  blockId?: string;
  activeText?: string;
  activeBg?: string;
  preventFocusOnOpen: boolean;
  onPickColor?: (kind: "text" | "background", color: BlockColor) => void;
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
              onPickColor={onPickColor}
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
              onPickColor={onPickColor}
            />
          ))
        : null}
    </div>
  );
}

/** Expandable block color section for compact block action menus. */
export function BlockColorSection({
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
