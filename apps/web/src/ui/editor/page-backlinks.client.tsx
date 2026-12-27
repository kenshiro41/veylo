import { shallow } from "@tanstack/react-store";
import { type BacklinkEntry, type BacklinksSummary } from "@/application/pages/page-links-model";
import { deriveVaultPageBacklinks, useVault } from "@/application/vault.client";
import { Icon } from "@/ui/primitives/icon";
import styles from "@/ui/editor/page-backlinks.module.css";

function sameBacklinksSummary(a: BacklinksSummary, b: BacklinksSummary): boolean {
  if (a.uncachedCount !== b.uncachedCount || a.entries.length !== b.entries.length) {
    return false;
  }
  for (let index = 0; index < a.entries.length; index++) {
    const left = a.entries[index];
    const right = b.entries[index];
    if (
      left.item.id !== right.item.id ||
      left.title !== right.title ||
      left.icon !== right.icon ||
      left.path !== right.path
    ) {
      return false;
    }
  }
  return true;
}

export function PageBacklinksSectionView({
  entries,
  uncachedCount,
}: {
  entries: readonly BacklinkEntry[];
  uncachedCount: number;
}) {
  if (entries.length === 0 && uncachedCount === 0) return null;

  return (
    <section className={styles.section} aria-label="バックリンク" data-testid="page-backlinks">
      <details className={styles.disclosure} open={entries.length > 0}>
        <summary className={styles.summary}>
          <Icon name="link" size={14} />
          <span className={styles.heading}>バックリンク</span>
          <span className={styles.count}>{entries.length}</span>
          {uncachedCount > 0 ? (
            <span className={styles.limitBadge}>未取得 {uncachedCount}件</span>
          ) : null}
        </summary>
        <div className={styles.body}>
          {entries.length > 0 ? (
            <ul className={styles.list} aria-label="参照元のページ">
              {entries.map((entry) => (
                <li key={entry.item.id} className={styles.item}>
                  <a href={`#page=${entry.item.id}`} className={styles.link}>
                    <span className={styles.icon} aria-hidden="true">
                      {entry.icon}
                    </span>
                    <span className={styles.text}>
                      <span className={styles.title}>{entry.title}</span>
                      {entry.path ? <span className={styles.path}>{entry.path}</span> : null}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className={styles.empty}>取得済みのページからこのページへのリンクはありません。</p>
          )}
          {uncachedCount > 0 ? (
            <p className={styles.limitNote}>
              本文未取得のページ（{uncachedCount}
              件）は復号していないためバックリンクの集計対象外です。
            </p>
          ) : null}
        </div>
      </details>
    </section>
  );
}

export function PageBacklinks({ pageId }: { pageId: string }) {
  const summary = useVault(
    (state) => {
      if (state.phase !== "open") return { entries: [], uncachedCount: 0 };
      const baseUrl = typeof window !== "undefined" ? window.location.href : undefined;
      return deriveVaultPageBacklinks(pageId, baseUrl);
    },
    { compare: sameBacklinksSummary },
  );
  const phase = useVault((state) => state.phase, { compare: shallow });
  if (phase !== "open") return null;
  return (
    <PageBacklinksSectionView entries={summary.entries} uncachedCount={summary.uncachedCount} />
  );
}
