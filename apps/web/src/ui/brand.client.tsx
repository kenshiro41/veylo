import styles from "@/ui/brand.module.css";

export function Brand({ compact = false }: { compact?: boolean }) {
  return (
    <div className={compact ? `${styles.brand} ${styles.compact}` : styles.brand}>
      <img
        className={styles.mark}
        src="/icon.svg"
        alt=""
        width={compact ? 24 : 28}
        height={compact ? 24 : 28}
      />
      <span>
        veylo<span className={styles.dot}>.</span>
      </span>
    </div>
  );
}
