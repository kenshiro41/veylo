import { lazy, Suspense } from "react";
import { Button } from "@astryxdesign/core/Button";
import { MultiSelector } from "@astryxdesign/core/MultiSelector";
import { Selector } from "@astryxdesign/core/Selector";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import type { Item } from "@veylo/core";
import { add, updatePage } from "../application/vault.client";
import { IconButton, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import type { Panel } from "./panel";

const Editor = lazy(() => import("./editor.client"));
export default function Document({
  item: selected,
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
  return selected ? (
    <article className="document">
      <div className="document-topline">
        <div>
          <IconButton
            name="star"
            label="お気に入りに切り替え"
            active={selected.favorite}
            onClick={() =>
              run(() => updatePage(selected.id, (current) => ({ favorite: !current.favorite })))
            }
          />
          <IconButton name="history" label="変更履歴" onClick={() => panel("history")} />
          <IconButton name="trash" label="削除" onClick={() => panel("delete")} />
        </div>
      </div>
      <div className="document-icon">
        <button
          aria-label="ページアイコンを変更"
          onClick={() => {
            const icons = ["📄", "🌿", "💡", "📚", "☕", "✦"];
            run(() =>
              updatePage(selected.id, (current) => ({
                icon: icons[(icons.indexOf(current.icon) + 1) % icons.length],
              })),
            );
          }}
        >
          {selected.icon}
        </button>
      </div>
      <input
        className="page-title"
        aria-label="ページタイトル"
        value={selected.title}
        maxLength={300}
        placeholder="無題のページ"
        onChange={(e) => run(() => updatePage(selected.id, { title: e.target.value }))}
      />
      <div className="document-meta">
        <SecurityIcon
          name="lock"
          label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
        />
        <SecurityIcon name="shield" label="エンドツーエンド暗号化" />
      </div>
      <div className="document-properties">
        <div className="property-row">
          <span className="property-label">＃ タグ</span>
          <InternationalizationProvider
            locale="ja-JP"
            messages={{ "ja-JP": jaJP }}
            overrides={{
              "ja-JP": {
                "@astryx.multiSelector.searchOptions": "タグを検索",
                "@astryx.multiSelector.createOption": "「{query}」を追加",
                "@astryx.multiSelector.optionCreated": "{label}を追加しました",
              },
            }}
          >
            <MultiSelector
              key={selected.id}
              label="タグ"
              isLabelHidden
              containerClassName="tags-select"
              size="md"
              options={tags}
              value={selected.tags}
              triggerDisplay="labels"
              placeholder="タグを選択・追加"
              hasSearch
              hasCreate
              searchPlaceholder="検索・新規追加（カンマ区切り可）"
              onChange={(values, change) => {
                run(() =>
                  updatePage(selected.id, (current) => ({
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
              }}
            />
          </InternationalizationProvider>
        </div>
        <div className="property-row">
          <span className="property-label">
            <Icon name="note" size={13} />
            親ページ
          </span>
          <InternationalizationProvider locale="ja-JP" messages={{ "ja-JP": jaJP }}>
            <Selector
              key={selected.id}
              label="親ページ"
              isLabelHidden
              containerClassName="parent-select"
              size="md"
              variant="ghost"
              options={[
                { value: "", label: "親ページなし" },
                ...pages
                  .filter((i) => i.id !== selected.id)
                  .map((i) => ({ value: i.id, label: i.title || "無題" })),
              ]}
              value={selected.parentId ?? ""}
              hasSearch
              searchPlaceholder="親ページを検索"
              onChange={(value) =>
                run(() => updatePage(selected.id, { parentId: value || null }))
              }
            />
          </InternationalizationProvider>
        </div>
      </div>
      <div className="document-rule" />
      <Suspense fallback={<p className="muted">エディタを開いています…</p>}>
        <Editor key={selected.id} item={selected} dark={dark} />
      </Suspense>
      <div className="document-footer">
        <Icon name="lock" size={12} />
        <span>変更は暗号化して自動保存されます</span>
        <span className="footer-shortcut">/ でブロックを追加</span>
      </div>
    </article>
  ) : (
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
        onClick={() => run(() => add())}
      />
    </div>
  );
}
