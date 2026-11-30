import { type ReactNode } from "react";
import styles from "@/ui/primitives/surface.module.css";

export function SectionHeading({
  children,
  first = false,
  meta,
}: {
  children: ReactNode;
  first?: boolean;
  meta?: ReactNode;
}) {
  return (
    <h3
      className={
        first ? `${styles.sectionHeading} ${styles.sectionHeadingFirst}` : styles.sectionHeading
      }
    >
      {meta === undefined ? children : <span>{children}</span>}
      {meta !== undefined && <small className={styles.sectionMeta}>{meta}</small>}
    </h3>
  );
}
