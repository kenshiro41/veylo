import { type ComponentProps, type ReactNode } from "react";
import styles from "@/ui/primitives/button.module.css";

type ButtonProps = Omit<ComponentProps<"button">, "children"> & {
  label: string;
  icon?: ReactNode;
  variant?: "primary" | "destructive";
  size?: "sm";
  width?: "100%";
  busy?: boolean;
};

export function Button({
  label,
  icon,
  variant,
  size,
  width,
  busy = false,
  disabled,
  type = "button",
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      type={type === "submit" ? "submit" : type === "reset" ? "reset" : "button"}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      data-variant={variant}
      data-size={size}
      data-full-width={width === "100%" || undefined}
      className={[styles.button, className].filter(Boolean).join(" ")}
    >
      {icon}
      {label}
    </button>
  );
}
