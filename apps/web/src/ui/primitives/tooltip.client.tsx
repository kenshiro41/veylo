import { Tooltip, TooltipAnchor, useTooltipStore } from "@ariakit/react";
import { Icon } from "@/ui/primitives/icon";
import iconStyles from "@/ui/primitives/icon-button.module.css";
import styles from "@/ui/primitives/tooltip.module.css";

export function IconTooltip({
  name,
  label,
  size,
}: {
  name: string;
  label: string;
  size?: "sm" | "row";
}) {
  const tooltip = useTooltipStore();
  return (
    <>
      <TooltipAnchor
        store={tooltip}
        render={<button type="button" aria-label={label} />}
        data-size={size}
        className={iconStyles.iconButton}
        aria-label={label}
        onClick={tooltip.show}
      >
        <Icon name={name} size={size === "sm" ? 14 : undefined} />
      </TooltipAnchor>
      <Tooltip store={tooltip} portal={false} fixed className={styles.tooltip}>
        {label}
      </Tooltip>
    </>
  );
}
