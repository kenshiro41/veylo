import { type ComponentProps, lazy, Suspense, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  add,
  ensurePageDocument,
  hasPageDocument,
  isWorkspaceReadOnly,
  report,
  updatePage,
  useVault,
} from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { sameParentItems, sortedTags, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { type Panel } from "@/ui/panel";
import { Button } from "@/ui/primitives/button.client";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { Icon } from "@/ui/primitives/icon";
import { SearchSelect, TagSelect } from "@/ui/primitives/select.client";
import { orderedPages, type Item } from "@veylo/core";
const Editor = lazy(() => import("@/ui/editor/editor.client"));
const emptyTags: string[] = [];
export type DocumentItem = Pick<Item, "id" | "title" | "icon" | "favorite" | "parentId">;
const createPage = () => run(() => add());
function usePageTitle(item: DocumentItem | undefined): ComponentProps<"input">["onChange"] {
  return (event) => {
    if (item) run(() => updatePage(item.id, { title: event.target.value }));
  };
}
function usePageDocumentReady(itemId: string | undefined, loading: boolean) {
  const [tick, setTick] = useState(0);
  const docReady = Boolean(itemId && tick >= 0 && hasPageDocument(itemId));
  useEffect(() => {
    if (!itemId || loading || docReady) return;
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
  panel: (panel: Panel) => void;
}) {
  const changeTitle = usePageTitle(item);
  const workspaceReadOnly = useVault(isWorkspaceReadOnly);
  const loading = useVault((state) => !!item && state.uncachedPages.has(item.id));
  const readOnly = workspaceReadOnly || loading;
  const docReady = usePageDocumentReady(item?.id, loading);
  if (!item) return <EmptyDocument missing={missing} readOnly={readOnly} />;
  return (
    <article className="document">
      <DocumentActions item={item} panel={panel} readOnly={readOnly} />
      <PageIcon item={item} readOnly={readOnly} />
      <input
        className="page-title"
        aria-label="ページタイトル"
        value={item.title}
        maxLength={300}
        placeholder="無題のページ"
        onChange={changeTitle}
        readOnly={readOnly}
      />
      <PageProperties item={item} readOnly={readOnly} />
      <div className="document-rule" />
      {loading ? (
        <p className="muted">ページ本文の同期を待っています…</p>
      ) : !docReady ? (
        <p className="muted">エディタを開いています…</p>
      ) : (
        <Suspense fallback={<p className="muted">エディタを開いています…</p>}>
          <Editor key={item.id} item={item} dark={dark} readOnly={readOnly} />
        </Suspense>
      )}
      <div className="document-footer">
        <Icon name="lock" size={12} />
        <span>{readOnly ? "閲覧のみ" : "変更は暗号化して自動保存されます"}</span>
        {!readOnly && <span className="footer-shortcut">/ でブロックを追加</span>}
      </div>
    </article>
  );
}
function useDocumentActionsModel({
  item,
  panel,
}: {
  item: DocumentItem;
  panel: (panel: Panel) => void;
}) {
  const favorite = () =>
    run(() => updatePage(item.id, (current) => ({ favorite: !current.favorite })));
  const history = () => panel("history");
  const remove = () => panel("delete");
  return { item, favorite, history, remove };
}
function DocumentActions({
  item,
  panel,
  readOnly,
}: {
  item: DocumentItem;
  panel: (panel: Panel) => void;
  readOnly: boolean;
}) {
  const { favorite, history, remove } = useDocumentActionsModel({ item, panel });
  return (
    <div className="document-topline">
      <div>
        {!readOnly && (
          <IconButton
            name="star"
            label="お気に入りに切り替え"
            active={item.favorite}
            onClick={favorite}
          />
        )}
        <IconButton name="history" label="変更履歴" onClick={history} />
        {!readOnly && <IconButton name="trash" label="削除" onClick={remove} />}
      </div>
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
    <div className="document-icon">
      <button
        type="button"
        aria-label="ページアイコンを変更"
        onClick={changeIcon}
        disabled={readOnly}
      >
        {item.icon}
      </button>
    </div>
  );
}
function usePageTagsModel(itemId: string) {
  const tags = useVault(useShallow((state) => sortedTags(state.items)));
  const selectedTags = useVault(
    useShallow((state) => state.items.find((entry) => entry.id === itemId)?.tags ?? emptyTags),
  );
  const changeTags = (values: string[]) => {
    run(() => updatePage(itemId, { tags: values }));
  };
  const createTags = (query: string) => {
    run(() =>
      updatePage(itemId, (current) => ({
        tags: Array.from(
          new Set([
            ...current.tags,
            ...query
              .split(",")
              .map((tag) => tag.trim())
              .filter(Boolean),
          ]),
        ),
      })),
    );
  };
  return { tags, selectedTags, changeTags, createTags };
}
function PageTags({ itemId, readOnly }: { itemId: string; readOnly: boolean }) {
  const { tags, selectedTags, changeTags, createTags } = usePageTagsModel(itemId);
  return (
    <div className="property-row">
      <span className="property-label">＃ タグ</span>
      <TagSelect
        key={itemId}
        label="タグ"
        className="tags-select"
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
    <div className="property-row">
      <span className="property-label">
        <Icon name="note" size={13} />
        親ページ
      </span>
      <SearchSelect
        key={itemId}
        label="親ページ"
        className="parent-select"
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
    <div className="document-properties">
      <PageTags itemId={item.id} readOnly={readOnly} />
      <PageParent itemId={item.id} parentId={item.parentId} readOnly={readOnly} />
    </div>
  );
}
function EmptyDocument({ missing, readOnly }: { missing: boolean; readOnly: boolean }) {
  return (
    <div className="empty-state">
      <span>✳</span>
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
