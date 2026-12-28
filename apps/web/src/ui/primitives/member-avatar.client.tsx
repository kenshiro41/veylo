import styles from "./member-avatar.module.css";

const TONES = [styles.tone0, styles.tone1, styles.tone2, styles.tone3] as const;

function pickTone(seed: string): string {
  let hash = 0;
  for (let index = 0; index < seed.length; index++) {
    hash = (hash * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return TONES[hash % TONES.length];
}

function avatarInitial(displayName: string | undefined): string {
  const trimmed = displayName?.trim();
  if (!trimmed) return "名";
  return Array.from(trimmed)[0]?.toUpperCase() ?? "名";
}

export function MemberAvatar({
  seed,
  displayName,
  avatarUrl,
  size = "sm",
}: {
  seed: string;
  displayName?: string;
  avatarUrl?: string;
  size?: "sm" | "md";
}) {
  const sizeClass = size === "md" ? styles.md : styles.sm;
  return (
    <span
      className={`${styles.avatar} ${sizeClass} ${avatarUrl ? "" : pickTone(seed)}`}
      aria-hidden="true"
    >
      {avatarUrl ? (
        <img className={styles.image} src={avatarUrl} alt="" decoding="async" />
      ) : (
        avatarInitial(displayName)
      )}
    </span>
  );
}
