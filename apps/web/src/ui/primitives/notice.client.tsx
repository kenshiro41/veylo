import { type ReactNode } from "react";
import styles from "@/ui/primitives/surface.module.css";

type NoticeProps = {
  children: ReactNode;
} & (
  | { variant?: "info"; block?: boolean }
  | { variant: "error" | "success"; block?: never }
);

export function Notice({ children, variant = "info", block }: NoticeProps) {
  if (variant === "success") return <output className={styles.success}>{children}</output>;
  if (variant === "error")
    return (
      <p role="alert" className={styles.noticeError}>
        {children}
      </p>
    );
  if (block) return <div className={styles.notice}>{children}</div>;
  return <p className={styles.notice}>{children}</p>;
}
