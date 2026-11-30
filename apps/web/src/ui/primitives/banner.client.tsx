import { type ReactNode } from "react";
import styles from "@/ui/primitives/surface.module.css";

export function Banner({
  title,
  icon,
  action,
  children,
}: {
  title: string;
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={styles.banner}>
      {icon && (
        <span className={styles.bannerIcon} aria-hidden="true">
          {icon}
        </span>
      )}
      <div className={styles.bannerBody}>
        <h3>{title}</h3>
        {children}
      </div>
      {action}
    </div>
  );
}
