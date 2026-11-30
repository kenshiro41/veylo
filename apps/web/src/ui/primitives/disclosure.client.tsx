import { type ReactNode } from "react";
import styles from "@/ui/primitives/surface.module.css";

export function Disclosure({ summary, children }: { summary: string; children: ReactNode }) {
  return (
    <details className={styles.disclosure}>
      <summary>{summary}</summary>
      {children}
    </details>
  );
}
