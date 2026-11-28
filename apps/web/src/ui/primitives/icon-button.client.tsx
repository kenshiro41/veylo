import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/primitives/icon-button.module.css";

export function IconButton({
  name,
  label,
  onClick,
  active = false,
}: {
  name: string;
  label: string;
  onClick: () => void;
  active?: boolean;
}) {
  return (
    <button
      type="button"
      className={`icon-button ${styles.iconButton} ${active ? "active" : ""}`}
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      <Icon name={name} />
    </button>
  );
}
