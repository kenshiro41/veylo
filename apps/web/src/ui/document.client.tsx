import { type ComponentProps, lazy, Suspense } from "react";
import { type Panel } from "./panel";
import { type Item } from "@veylo/core";
import { Button } from "@astryxdesign/core/Button";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Selector } from "@astryxdesign/core/Selector";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import { add, updatePage, useVault, isWorkspaceReadOnly } from "../application/vault.client";
import { IconButton } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
const Editor = lazy(() => import("./editor.client"));
const messages = { "ja-JP": jaJP };
const overrides = {
  "ja-JP": {
    "@astryx.multiSelector.searchOptions": "タグを検索",
    "@astryx.multiSelector.createOption": "「{query}」を追加",
    "@astryx.multiSelector.optionCreated": "{label}を追加しました",
  },
};
const createPage = () => run(() => add());
function usePageTitle(item: Item | undefined): ComponentProps<"input">["onChange"] {
  return (event) => {
    if (item) run(() => updatePage(item.id, { title: event.target.value }));
  };
}
export default function Document({
  item,
  missing = false,
  pages,
  tags,
  dark,
  panel,
}: {
  item: Item | undefined;
  missing?: boolean;
  pages: Item[];
  tags: string[];
  dark: boolean;
  panel: (panel: Panel) => void;
}) {
  const changeTitle = usePageTitle(item);
  const workspaceReadOnly = useVault(isWorkspaceReadOnly);
  const loading = useVault((state) => !!item && state.uncachedPages.has(item.id));
  const readOnly = workspaceReadOnly || loading;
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
      <PageProperties item={item} pages={pages} tags={tags} readOnly={readOnly} />
      <div className="document-rule" />
      {loading ? (
        <p className="muted">ページ本文の同期を待っています…</p>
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
function useDocumentActionsModel({ item, panel }: { item: Item; panel: (panel: Panel) => void }) {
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
  item: Item;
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
function usePageIconModel({ item }: { item: Item }) {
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
function PageIcon({ item, readOnly }: { item: Item; readOnly: boolean }) {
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
function usePagePropertiesModel({
  item,
  pages,
  tags,
}: {
  item: Item;
  pages: Item[];
  tags: string[];
}) {
  const changeTags: ComponentProps<typeof MultiSelector>["onChange"] = (values, change) => {
    run(() =>
      updatePage(item.id, (current) => ({
        tags:
          change?.type === "create"
            ? Array.from(
                new Set([
                  ...current.tags,
                  ...change.query
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean),
                ]),
              )
            : values,
      })),
    );
  };
  const changeParent: ComponentProps<typeof Selector>["onChange"] = (value: string) =>
    run(() => updatePage(item.id, { parentId: value || null }));
  const parents = [
    { value: "", label: "親ページなし" },
    ...pages
      .filter((page) => page.id !== item.id)
      .map((page) => ({ value: page.id, label: page.title || "無題" })),
  ];
  return { item, tags, changeTags, parents, changeParent };
}
function PageProperties({
  item,
  pages,
  tags,
  readOnly,
}: {
  item: Item;
  pages: Item[];
  tags: string[];
  readOnly: boolean;
}) {
  const { changeTags, parents, changeParent } = usePagePropertiesModel({ item, pages, tags });
  return (
    <div className="document-properties">
      <div className="property-row">
        <span className="property-label">＃ タグ</span>
        <InternationalizationProvider locale="ja-JP" messages={messages} overrides={overrides}>
          <MultiSelector
            key={item.id}
            label="タグ"
            isLabelHidden
            containerClassName="tags-select"
            size="md"
            options={tags}
            value={item.tags}
            isDisabled={readOnly}
            triggerDisplay="labels"
            placeholder="タグを選択・追加"
            hasSearch
            hasCreate
            searchPlaceholder="検索・新規追加（カンマ区切り可）"
            onChange={changeTags}
          />
        </InternationalizationProvider>
      </div>
      <div className="property-row">
        <span className="property-label">
          <Icon name="note" size={13} />
          親ページ
        </span>
        <InternationalizationProvider locale="ja-JP" messages={messages}>
          <Selector
            key={item.id}
            label="親ページ"
            isLabelHidden
            containerClassName="parent-select"
            size="md"
            variant="ghost"
            options={parents}
            value={item.parentId ?? ""}
            isDisabled={readOnly}
            hasSearch
            searchPlaceholder="親ページを検索"
            onChange={changeParent}
          />
        </InternationalizationProvider>
      </div>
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
