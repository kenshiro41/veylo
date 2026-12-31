import { useComboboxContext } from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import { type ComponentProps, type RefObject, useEffect } from "react";
import { useVault } from "@/application/vault.client";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { SearchSelect } from "@/ui/primitives/select.client";
import styles from "@/ui/pages/sidebar.module.css";

export function ActiveTagBar({
  tags,
  clearTag,
}: {
  tags: string[];
  clearTag: ComponentProps<"button">["onClick"];
}) {
  if (!tags.length) return null;
  return (
    <div className={styles.activeTagBar} data-testid="active-tag-filter">
      <div className={styles.activeTags}>
        {tags.map((tag) => (
          <button
            key={tag}
            type="button"
            className={styles.activeTagLabel}
            title={`#${tag}`}
            aria-label={`#${tag} を解除`}
            value={tag}
            onClick={clearTag}
          >
            <span className={styles.tagHash} aria-hidden="true">
              #
            </span>
            <span className={styles.tagName}>{tag}</span>
            <span aria-hidden="true">×</span>
          </button>
        ))}
      </div>
      {tags.length > 1 && (
        <button type="button" className={styles.clearTagButton} onClick={clearTag}>
          すべて解除
        </button>
      )}
    </div>
  );
}

function TagFooter({ clearTags, manage }: { clearTags?: () => void; manage: () => void }) {
  const combobox = useComboboxContext();
  const select = (action: () => void) => () => {
    combobox?.hide();
    action();
  };
  return (
    <div className={styles.tagsFooter}>
      {clearTags && (
        <button type="button" className={styles.tagsFooterAction} onClick={select(clearTags)}>
          タグフィルターを解除
        </button>
      )}
      <button type="button" className={styles.tagsFooterAction} onClick={select(manage)}>
        タグを管理
      </button>
    </div>
  );
}

function useTagOptions(tags: string[], setTags: (tags: string[]) => void) {
  const available = useVault((state) => sortedTags(state.items), { compare: shallow });
  useEffect(() => {
    const remaining = tags.filter((tag) => available.includes(tag));
    if (remaining.length !== tags.length) setTags(remaining);
  }, [available, tags, setTags]);
  const options = available.map((value) => ({
    value,
    label: tags.includes(value) ? `${value}（解除）` : value,
  }));
  const toggleTag = (tag: string) =>
    setTags(tags.includes(tag) ? tags.filter((value) => value !== tag) : [...tags, tag]);
  return { options, toggleTag };
}

export function SidebarTags({
  tags,
  setTags,
  clearTags,
  triggerRef,
  manage,
}: {
  manage: () => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  tags: string[];
  setTags: (tags: string[]) => void;
  clearTags: () => void;
}) {
  const { options, toggleTag } = useTagOptions(tags, setTags);
  if (!options.length) return null;
  const leading = (
    <span className={styles.tagHash} aria-hidden="true">
      #
    </span>
  );
  const trailing = (
    <small className={styles.count} aria-hidden="true">
      {options.length}
    </small>
  );
  const footer = <TagFooter clearTags={tags.length ? clearTags : undefined} manage={manage} />;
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
      value=""
      onChange={toggleTag}
      footer={footer}
    />
  );
}
