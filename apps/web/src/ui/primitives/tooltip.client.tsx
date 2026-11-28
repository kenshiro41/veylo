import { Tooltip, TooltipAnchor, useTooltipStore } from "@ariakit/react";
import { Icon } from "@/ui/primitives/icon";
import iconStyles from "@/ui/primitives/icon-button.module.css";
import styles from "@/ui/primitives/tooltip.module.css";

export function IconTooltip({ name, label }: { name: string; label: string }) {
  const tooltip = useTooltipStore();
  return (
    <>
      <TooltipAnchor
        store={tooltip}
        render={<button type="button" aria-label={label} />}
        className={`icon-button ${iconStyles.iconButton}`}
        aria-label={label}
        onClick={tooltip.show}
      >
        <Icon name={name} size={16} />
      </TooltipAnchor>
      <Tooltip store={tooltip} portal={false} fixed className={styles.tooltip}>
        {label}
      </Tooltip>
    </>
  );
}
