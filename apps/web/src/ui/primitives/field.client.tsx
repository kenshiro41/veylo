import { type ReactNode } from "react";
import styles from "@/ui/primitives/field.module.css";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className={`field ${styles.field}`}>
      <span>{label}</span>
      {children}
    </label>
  );
}
