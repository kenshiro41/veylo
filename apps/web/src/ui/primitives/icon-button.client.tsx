import { type ComponentProps } from "react";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/primitives/icon-button.module.css";

type IconButtonProps = Omit<ComponentProps<"button">, "children" | "type"> & {
  name: string;
  label: string;
  active?: boolean;
};

export function IconButton({ name, label, active = false, className, ...props }: IconButtonProps) {
  return (
    <button
      {...props}
      type="button"
      className={["icon-button", styles.iconButton, active ? "active" : "", className]
        .filter(Boolean)
        .join(" ")}
      aria-label={label}
      title={label}
    >
      <Icon name={name} />
    </button>
  );
}
