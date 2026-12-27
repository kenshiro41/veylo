import { shallow } from "@tanstack/react-store";
import type { ComponentProps } from "react";
import { updatePage, useVault } from "@/application/vault.client";
import { mergeTags } from "@/ui/editor/page-tags";
import { run } from "@/ui/hooks/use-async-action";
import { sameParentItems, sortedTags, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { Icon } from "@/ui/primitives/icon";
import { SearchSelect, TagSelect } from "@/ui/primitives/select.client";
import { orderedPages, type Item } from "@veylo/core";
import styles from "@/ui/editor/document.module.css";

const emptyTags: string[] = [];

function usePageTagsModel(itemId: string) {
  const tags = useVault((state) => sortedTags(state.items), { compare: shallow });
  const selectedTags = useVault(
    (state) => state.items.find((entry) => entry.id === itemId)?.tags ?? emptyTags,
    { compare: shallow },
  );
  const changeTags = (values: string[]) => {
    run(() => updatePage(itemId, { tags: values }));
  };
  const createTags = (query: string) => {
    run(() =>
      updatePage(itemId, (current) => ({
        tags: mergeTags(current.tags, query),
      })),
    );
  };
  return { tags, selectedTags, changeTags, createTags };
}

function PageTags({ itemId, readOnly }: { itemId: string; readOnly: boolean }) {
  const { tags, selectedTags, changeTags, createTags } = usePageTagsModel(itemId);
  return (
    <div className={styles.propertyRow} data-testid="property-row">
      <span className={styles.propertyLabel} data-testid="property-label">
        <span className={styles.propertyGlyph} aria-hidden="true">
          #
        </span>
        タグ
      </span>
      <TagSelect
        key={itemId}
        label="タグ"
        className={styles.tagsSelect}
        options={tags}
        value={selectedTags}
        disabled={readOnly}
        searchLabel="タグを検索"
        placeholder="検索・新規追加（カンマ区切り可）"
        onCreate={createTags}
        onChange={changeTags}
      />
    </div>
  );
}

function descendantIds(items: readonly Pick<Item, "id" | "parentId">[], rootId: string) {
  const children = new Map<string, string[]>();
  for (const item of items) {
    if (!item.parentId) continue;
    const list = children.get(item.parentId) ?? [];
    list.push(item.id);
    children.set(item.parentId, list);
  }
  const excluded = new Set([rootId]);
  const pending = [rootId];
  while (pending.length) {
    const id = pending.pop();
    if (!id) continue;
    for (const child of children.get(id) ?? []) {
      if (excluded.has(child)) continue;
      excluded.add(child);
      pending.push(child);
    }
  }
  return excluded;
}

function usePageParentModel(itemId: string) {
  const items = useVaultSelector((state) => state.items, sameParentItems);
  const pages = orderedPages(items);
  const excluded = descendantIds(pages, itemId);
  const changeParent: ComponentProps<typeof SearchSelect>["onChange"] = (value: string) =>
    run(() => updatePage(itemId, { parentId: value || null }));
  const parents = [
    { value: "", label: "親ページなし" },
    ...pages
      .filter((page) => !excluded.has(page.id))
      .map((page) => ({ value: page.id, label: page.title || "無題" })),
  ];
  return { parents, changeParent };
}

function PageParent({
  itemId,
  parentId,
  readOnly,
}: {
  itemId: string;
  parentId: string | null;
  readOnly: boolean;
}) {
  const { parents, changeParent } = usePageParentModel(itemId);
  return (
    <div className={styles.propertyRow} data-testid="property-row">
      <span className={styles.propertyLabel} data-testid="property-label">
        <Icon name="note" size={14} />
        親ページ
      </span>
      <SearchSelect
        key={itemId}
        label="親ページ"
        className={styles.parentSelect}
        options={parents}
        value={parentId ?? ""}
        disabled={readOnly}
        searchLabel="親ページを検索"
        onChange={changeParent}
      />
    </div>
  );
}

export function PageProperties({
  item,
  readOnly,
}: {
  item: Pick<Item, "id" | "parentId">;
  readOnly: boolean;
}) {
  return (
    <div className={styles.properties}>
      <PageTags itemId={item.id} readOnly={readOnly} />
      <PageParent itemId={item.id} parentId={item.parentId} readOnly={readOnly} />
    </div>
  );
}
