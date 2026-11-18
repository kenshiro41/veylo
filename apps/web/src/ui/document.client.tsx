import { type ComponentProps, lazy, Suspense } from "react";
import { type Panel } from "./panel";
import { type Item } from "@veylo/core";
import { Button } from "@astryxdesign/core/Button";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Selector } from "@astryxdesign/core/Selector";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import { add, updatePage } from "../application/vault.client";
import { IconButton, SecurityIcon } from "./components.client";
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
  shared,
  dark,
  panel,
}: {
  item: Item | undefined;
  missing?: boolean;
  pages: Item[];
  tags: string[];
  shared: boolean;
  dark: boolean;
  panel: (panel: Panel) => void;
}) {
  const changeTitle = usePageTitle(item);
  if (!item) return <EmptyDocument missing={missing} />;
  return (
    <article className="document">
      <DocumentActions item={item} panel={panel} />
      <PageIcon item={item} />
      <input
        className="page-title"
        aria-label="ページタイトル"
        value={item.title}
        maxLength={300}
        placeholder="無題のページ"
        onChange={changeTitle}
      />
      <div className="document-meta">
        <SecurityIcon
          name="lock"
          label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
        />
        <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
      </div>
      <PageProperties item={item} pages={pages} tags={tags} />
      <div className="document-rule" />
      <Suspense fallback={<p className="muted">エディタを開いています…</p>}>
        <Editor key={item.id} item={item} dark={dark} />
      </Suspense>
      <div className="document-footer">
        <Icon name="lock" size={12} />
        <span>変更は暗号化して自動保存されます</span>
        <span className="footer-shortcut">/ でブロックを追加</span>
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
function DocumentActions({ item, panel }: { item: Item; panel: (panel: Panel) => void }) {
  const { favorite, history, remove } = useDocumentActionsModel({ item, panel });
  return (
    <div className="document-topline">
      <div>
        <IconButton
          name="star"
          label="お気に入りに切り替え"
          active={item.favorite}
          onClick={favorite}
        />
        <IconButton name="history" label="変更履歴" onClick={history} />
        <IconButton name="trash" label="削除" onClick={remove} />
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
function PageIcon({ item }: { item: Item }) {
  const { changeIcon } = usePageIconModel({ item });
  return (
    <div className="document-icon">
      <button type="button" aria-label="ページアイコンを変更" onClick={changeIcon}>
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
function PageProperties({ item, pages, tags }: { item: Item; pages: Item[]; tags: string[] }) {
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
            hasSearch
            searchPlaceholder="親ページを検索"
            onChange={changeParent}
          />
        </InternationalizationProvider>
      </div>
    </div>
  );
}
function EmptyDocument({ missing }: { missing: boolean }) {
  return (
    <div className="empty-state">
      <span>✳</span>
      <h1>{missing ? "ページを開けません" : "ページがありません"}</h1>
      <p>
        {missing
          ? "ページが見つからないか、アクセス権限がありません。サイドバーからページを選択してください。"
          : "ページを作成してメモを追加できます。"}
      </p>
      <Button
        label="ページを作成"
        variant="primary"
        icon={<Icon name="plus" />}
        onClick={createPage}
      />
    </div>
  );
}
