import { useComboboxContext } from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import { type RefObject, useEffect } from "react";
import { useVault } from "@/application/vault.client";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { SearchSelect } from "@/ui/primitives/select.client";
import styles from "@/ui/pages/sidebar.module.css";

export function ActiveTagBar({ tag, clearTag }: { tag: string; clearTag: () => void }) {
  if (!tag) return null;
  return (
    <div className={styles.activeTagBar} data-testid="active-tag-filter">
      <span className={styles.activeTagLabel} title={`#${tag}`}>
        <span className={styles.tagHash} aria-hidden="true">
          #
        </span>
        <span className={styles.tagName}>{tag}</span>
      </span>
      <button type="button" className={styles.clearTagButton} onClick={clearTag}>
        解除
      </button>
    </div>
  );
}

function TagFooter({ clearTag, manage }: { clearTag?: () => void; manage: () => void }) {
  const combobox = useComboboxContext();
  const select = (action: () => void) => () => {
    combobox?.hide();
    action();
  };
  return (
    <div className={styles.tagsFooter}>
      {clearTag && (
        <button type="button" className={styles.tagsFooterAction} onClick={select(clearTag)}>
          タグフィルターを解除
        </button>
      )}
      <button type="button" className={styles.tagsFooterAction} onClick={select(manage)}>
        タグを管理
      </button>
    </div>
  );
}

export function SidebarTags({
  tag,
  setTag,
  clearTag,
  triggerRef,
  manage,
}: {
  manage: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  tag: string;
  setTag: (tag: string) => void;
  clearTag: () => void;
}) {
  const tags = useVault((state) => sortedTags(state.items), { compare: shallow });
  useEffect(() => {
    if (tag && !tags.includes(tag)) setTag("");
  }, [tag, tags, setTag]);
  if (!tags.length) return null;
  const options = tags.map((value) => ({ value, label: value }));
  const leading = (
    <span className={styles.tagHash} aria-hidden="true">
      #
    </span>
  );
  const trailing = (
    <small className={styles.count} aria-hidden="true">
      {tags.length}
    </small>
  );
  const footer = <TagFooter clearTag={tag ? clearTag : undefined} manage={manage} />;
  return (
    <SearchSelect
      className={styles.tagsSelect}
      label="タグで絞り込み"
      searchLabel="タグフィルターを検索"
      triggerVariant="ghost"
      triggerRef={triggerRef}
      triggerLeading={leading}
      triggerText="タグ"
      triggerTrailing={trailing}
      options={options}
      value={tag}
      onChange={setTag}
      footer={footer}
    />
  );
}
