import {
  CALLOUT_VARIANT_META,
  CALLOUT_VARIANTS,
  type CalloutVariant,
  normalizeCalloutVariant,
} from "@/application/pages/editor-block-models";
import { setCalloutVariant, type VeyloBlock } from "@/ui/editor/editor-block-actions.client";
import type { VeyloEditor } from "@/ui/editor/editor-commands.client";
import { ActionItem, SectionToggleItem } from "@/ui/editor/mobile-block-menu-sections.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/editor-mobile.module.css";

function useCalloutVariantAction(editor: VeyloEditor, blockId: string, variant: CalloutVariant) {
  return () => {
    setCalloutVariant(editor, blockId, variant);
  };
}

function CalloutVariantItem({
  editor,
  blockId,
  variant,
  selected,
  preventFocusOnOpen,
}: {
  editor: VeyloEditor;
  blockId: string;
  variant: CalloutVariant;
  selected: boolean;
  preventFocusOnOpen: boolean;
}) {
  const meta = CALLOUT_VARIANT_META[variant];
  const handleSelect = useCalloutVariantAction(editor, blockId, variant);
  return (
    <ActionItem
      icon={<Icon name={meta.iconName} size={16} />}
      label={meta.label}
      selected={selected}
      preventFocusOnOpen={preventFocusOnOpen}
      onClick={handleSelect}
    />
  );
}

export function CalloutVariantSection({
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
  const activeVariant = normalizeCalloutVariant(props.variant);
  return (
    <>
      <SectionToggleItem
        iconName={CALLOUT_VARIANT_META[activeVariant].iconName}
        label="コールアウトの種類"
        expanded={expanded}
        preventFocusOnOpen={preventFocusOnOpen}
        onToggle={onToggle}
      />
      {expanded ? (
        <div className={styles.mobileMenuSubList}>
          {CALLOUT_VARIANTS.map((variant) => (
            <CalloutVariantItem
              key={variant}
              editor={editor}
              blockId={block.id}
              variant={variant}
              selected={variant === activeVariant}
              preventFocusOnOpen={preventFocusOnOpen}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}
