import { type ComponentProps } from "react";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/primitives/icon-button.module.css";

type IconButtonProps = Omit<ComponentProps<"button">, "children" | "type"> & {
  name: string;
  label: string;
  active?: boolean;
  size?: "sm" | "row";
};

export function IconButton({
  name,
  label,
  title,
  active = false,
  size,
  className,
  ...props
}: IconButtonProps) {
  return (
    <button
      {...props}
      type="button"
      data-size={size}
      className={[styles.iconButton, active ? styles.active : "", className]
        .filter(Boolean)
        .join(" ")}
      aria-label={label}
      title={title ?? label}
    >
      <Icon name={name} size={size === "sm" ? 14 : undefined} />
    </button>
  );
}
