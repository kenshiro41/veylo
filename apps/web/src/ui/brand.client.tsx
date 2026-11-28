import styles from "@/ui/brand.module.css";

export function Brand() {
  return (
    <div className={styles.brand}>
      <img className={styles.mark} src="/icon.svg" alt="" width={28} height={28} />
      <span>
        veylo<span className={styles.dot}>.</span>
      </span>
    </div>
  );
}
