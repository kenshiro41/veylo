import { shallow } from "@tanstack/react-store";
import {
  type ComponentProps,
  lazy,
  type RefObject,
  Suspense,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  add,
  ensurePageDocument,
  hasPageDocument,
  isWorkspaceReadOnly,
  report,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { DocumentSearchBar, PageTitleInput } from "@/ui/editor/document-search.client";
import { mergeTags } from "@/ui/editor/page-tags";
import { useDocumentSearch } from "@/ui/editor/use-document-search.client";
import { run } from "@/ui/hooks/use-async-action";
import { sameParentItems, sortedTags, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { type OpenPanel } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { SearchSelect, TagSelect } from "@/ui/primitives/select.client";
import { orderedPages, type Item } from "@veylo/core";
import styles from "@/ui/editor/document.module.css";

const Editor = lazy(() => import("@/ui/editor/editor.client"));
const emptyTags: string[] = [];
export type DocumentItem = Pick<Item, "id" | "title" | "icon" | "favorite" | "parentId">;
const createPage = () => run(() => add());
function usePageTitle(item: DocumentItem): ComponentProps<"input">["onChange"] {
  return (event) => {
    run(() => updatePage(item.id, { title: event.target.value }));
  };
}
function usePageDocumentReady(itemId: string, loading: boolean) {
  const [tick, setTick] = useState(0);
  const docReady = tick >= 0 && hasPageDocument(itemId);
  useEffect(() => {
    if (loading || docReady) return;
    let active = true;
    ensurePageDocument(itemId)
      .then(() => {
        if (active) setTick((value) => value + 1);
        return;
      })
      .catch((error: unknown) => {
        if (active) report(error);
      });
    return () => {
      active = false;
    };
  }, [itemId, loading, docReady]);
  return docReady;
}

export default function Document({
  item,
  missing = false,
  dark,
  panel,
}: {
  item: DocumentItem | undefined;
  missing?: boolean;
  dark: boolean;
  panel: OpenPanel;
}) {
  const workspaceReadOnly = useVault(isWorkspaceReadOnly);
  if (!item) return <EmptyDocument missing={missing} readOnly={workspaceReadOnly} />;
  return (
    <DocumentView
      key={item.id}
      item={item}
      dark={dark}
      panel={panel}
      workspaceReadOnly={workspaceReadOnly}
    />
  );
}

function DocumentView({
  item,
  dark,
  panel,
  workspaceReadOnly,
}: {
  item: DocumentItem;
  dark: boolean;
  panel: OpenPanel;
  workspaceReadOnly: boolean;
}) {
  const changeTitle = usePageTitle(item);
  const loading = useVault((state) => state.uncachedPages.has(item.id));
  const readOnly = workspaceReadOnly || loading;
  const docReady = usePageDocumentReady(item.id, loading);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const search = useDocumentSearch({
    title: item.title,
    titleInputRef,
    triggerRef: searchTriggerRef,
  });

  return (
    <article className={styles.document} data-testid="document">
      {search.open && (
        <DocumentSearchBar
          query={search.query}
          activeIndex={search.activeIndex}
          total={search.total}
          inputRef={search.inputRef}
          onQueryChange={search.changeQuery}
          onNext={search.nextMatch}
          onPrev={search.prevMatch}
          onClose={search.closeSearch}
        />
      )}
      <div className={styles.headerRow}>
        <PageIcon item={item} readOnly={readOnly} />
        <DocumentActions
          item={item}
          panel={panel}
          readOnly={readOnly}
          searchOpen={search.open}
          searchTriggerRef={searchTriggerRef}
          onToggleSearch={search.toggleSearch}
        />
      </div>
      <PageTitleInput
        title={item.title}
        readOnly={readOnly}
        onChange={changeTitle}
        inputRef={titleInputRef}
        matches={search.titleMatches}
        activeMatch={search.activeMatch}
      />
      <PageProperties item={item} readOnly={readOnly} />
      <hr className={styles.rule} data-testid="document-rule" />
      <output className={styles.statusText}>
        {loading ? "ページ本文の同期を待っています…" : !docReady ? "エディタを開いています…" : ""}
      </output>
      {!loading && docReady && (
        <Suspense fallback={<output className={styles.statusText}>エディタを開いています…</output>}>
          <Editor
            key={item.id}
            item={item}
            dark={dark}
            readOnly={readOnly}
            onSearchTargetChange={search.setSearchTarget}
          />
        </Suspense>
      )}
      {readOnly && (
        <div className={styles.footer}>
          <Icon name="lock" size={14} />
          <span>閲覧のみ</span>
        </div>
      )}
    </article>
  );
}

function useDocumentActionsModel({ item, panel }: { item: DocumentItem; panel: OpenPanel }) {
  const favorite = () =>
    run(() => updatePage(item.id, (current) => ({ favorite: !current.favorite })));
  const history: NonNullable<ComponentProps<"button">["onClick"]> = (event) =>
    panel("history", { origin: event.currentTarget });
  const remove = () => panel("delete");
  return { item, favorite, history, remove };
}
function DocumentActions({
  item,
  panel,
  readOnly,
  searchOpen,
  searchTriggerRef,
  onToggleSearch,
}: {
  item: DocumentItem;
  panel: OpenPanel;
  readOnly: boolean;
  searchOpen: boolean;
  searchTriggerRef: RefObject<HTMLButtonElement | null>;
  onToggleSearch: () => void;
}) {
  const { favorite, history, remove } = useDocumentActionsModel({ item, panel });
  return (
    <div className={styles.actions}>
      <IconButton
        ref={searchTriggerRef}
        name="search"
        size="row"
        label="ページ内を検索"
        active={searchOpen}
        aria-expanded={searchOpen}
        aria-controls="document-search-bar"
        onClick={onToggleSearch}
      />
      {!readOnly && (
        <IconButton
          name="star"
          size="row"
          label="お気に入りに切り替え"
          active={item.favorite}
          aria-pressed={item.favorite}
          onClick={favorite}
        />
      )}
      <IconButton name="history" size="row" label="変更履歴" onClick={history} />
      {!readOnly && <IconButton name="trash" size="row" label="削除" onClick={remove} />}
    </div>
  );
}
function usePageIconModel({ item }: { item: DocumentItem }) {
  const changeIcon = () => {
    const icons = ["📄", "🌿", "💡", "📚", "☕", "✦"];
    run(() =>
      updatePage(item.id, (current) => ({
        icon: icons[(icons.indexOf(current.icon) + 1) % icons.length],
      })),
    );
  };
  return { changeIcon, item };
}
function PageIcon({ item, readOnly }: { item: DocumentItem; readOnly: boolean }) {
  const { changeIcon } = usePageIconModel({ item });
  return (
    <button
      type="button"
      className={styles.iconButton}
      aria-label="ページアイコンを変更"
      onClick={changeIcon}
      disabled={readOnly}
    >
      {item.icon}
    </button>
  );
}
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
function PageProperties({ item, readOnly }: { item: DocumentItem; readOnly: boolean }) {
  return (
    <div className={styles.properties}>
      <PageTags itemId={item.id} readOnly={readOnly} />
      <PageParent itemId={item.id} parentId={item.parentId} readOnly={readOnly} />
    </div>
  );
}
function EmptyDocument({ missing, readOnly }: { missing: boolean; readOnly: boolean }) {
  return (
    <div className={styles.emptyState}>
      <div className={styles.emptyIcon} aria-hidden="true">
        <Icon name="note" size={20} />
      </div>
      <h1>{missing ? "ページを開けません" : "ページがありません"}</h1>
      <p>
        {missing
          ? "ページが見つからないか、アクセス権限がありません。サイドバーからページを選択してください。"
          : readOnly
            ? "このワークスペースは閲覧のみです。"
            : "ページを作成してメモを追加できます。"}
      </p>
      {!readOnly && (
        <Button
          label="ページを作成"
          variant="primary"
          icon={<Icon name="plus" />}
          onClick={createPage}
        />
      )}
    </div>
  );
}
