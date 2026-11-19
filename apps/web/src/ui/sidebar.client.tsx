const lock = () => run(lockVault);
const createPage = () => run(() => add());
const changeWorkspace: NonNullable<ComponentProps<typeof Selector>["onChange"]> = (value: string) =>
  run(() => switchWorkspace(value));
import { PageTree } from "./page-tree.client";
import { type ComponentProps, type ReactNode, useState } from "react";
import { type Panel } from "./panel";
import { type Item } from "@veylo/core";
import { useShallow } from "zustand/react/shallow";
import { Selector } from "@astryxdesign/core/Selector";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import { version as appVersion } from "../../../../package.json";
import { useVault, add, switchWorkspace, lockVault } from "../application/vault.client";
import { Brand, IconButton, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
function useSidebarModel({
  pages,
  tags,
  choose,
  panel,
}: {
  pages: Item[];
  tags: string[];
  choose: (item: Item) => void;
  panel: (panel: Panel) => void;
}) {
  const state = useVault(
    useShallow((candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
    })),
  );
  const currentWorkspace = state.workspaces.find((w) => w.id === state.workspaceId);
  const shared = Boolean(currentWorkspace?.access);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
  const messages = { "ja-JP": jaJP };
  const handleClick = () => panel("workspaces");
  const handleChange2: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setQuery(e.target.value);
  const handleClick2 = () => {
    setFavorites(false);
    setTag("");
    setQuery("");
  };
  const handleClick3 = () => setFavorites(!favorites);
  const handleClick4 = () => panel("import");
  const handleClick7 = () => panel("settings");
  return {
    shared,
    readOnly: currentWorkspace?.role === "viewer",
    currentWorkspace,
    messages: messages,
    state,
    handleClick: handleClick,
    query,
    handleChange2: handleChange2,
    favorites,
    handleClick2: handleClick2,
    pages,
    handleClick3: handleClick3,
    handleClick4: handleClick4,
    tag,
    choose,
    tags,
    setTag,
    handleClick7: handleClick7,
  };
}
type SidebarProps = {
  pages: Item[];
  tags: string[];
  choose: (item: Item) => void;
  panel: (panel: Panel) => void;
  dark: boolean;
  toggleDark: () => void;
  children: ReactNode;
};
function Sidebar({ pages, tags, choose, panel, dark, toggleDark, children }: SidebarProps) {
  const {
    readOnly,
    shared,
    currentWorkspace,
    messages,
    state,
    handleClick,
    query,
    handleChange2,
    favorites,
    handleClick2,
    handleClick3,
    handleClick4,
    tag,
    setTag,
    handleClick7,
  } = useSidebarModel({ pages, tags, choose, panel });
  return (
    <>
      <SidebarHeader
        shared={shared}
        currentWorkspace={currentWorkspace}
        messages={messages}
        state={state}
        handleChange={changeWorkspace}
        handleClick={handleClick}
        query={query}
        handleChange2={handleChange2}
      >
        {children}
      </SidebarHeader>
      <div className="sidebar-scroll">
        <nav className="vault-nav" aria-label="保管庫">
          <button type="button" className={!favorites ? "selected" : ""} onClick={handleClick2}>
            <Icon name="note" />
            <span>すべてのメモ</span>
            <small>{pages.length}</small>
          </button>
          <button type="button" className={favorites ? "selected" : ""} onClick={handleClick3}>
            <Icon name="star" />
            <span>お気に入り</span>
          </button>
        </nav>
        <div className="sidebar-section-title">
          {favorites ? (
            <span>お気に入り</span>
          ) : (
            <SecurityIcon
              name="lock"
              label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
            />
          )}
          {!readOnly && (
            <div className="sidebar-section-actions">
              <IconButton name="download" label="Notionからインポート" onClick={handleClick4} />
              <IconButton name="plus" label="ページを追加" onClick={createPage} />
            </div>
          )}
        </div>
        <PageTree
          pages={pages}
          query={query}
          favorites={favorites}
          tag={tag}
          choose={choose}
          readOnly={readOnly}
        />
        {!readOnly && (
          <button type="button" className="new-page" onClick={createPage}>
            <Icon name="plus" size={16} />
            新しいページ
          </button>
        )}
      </div>
      <SidebarTags tags={tags} tag={tag} setTag={setTag} />
      <SidebarFooter openSettings={handleClick7} dark={dark} toggleDark={toggleDark} />
    </>
  );
}
export default Sidebar;
function useTagSelection(tag: string, setTag: (tag: string) => void) {
  const select: ComponentProps<"button">["onClick"] = (event) => {
    const value = event.currentTarget.value;
    setTag(tag === value ? "" : value);
  };
  return select;
}
function SidebarTags({
  tags,
  tag,
  setTag,
}: {
  tags: string[];
  tag: string;
  setTag: (tag: string) => void;
}) {
  const select = useTagSelection(tag, setTag);
  if (!tags.length) return null;
  return (
    <>
      <div className="sidebar-section-title">
        <span>タグ</span>
        {tag && (
          <button type="button" className="text-button" onClick={select}>
            解除
          </button>
        )}
      </div>
      <div className="sidebar-tags">
        {tags.map((value) => (
          <button
            type="button"
            key={value}
            value={value}
            className={tag === value ? "selected" : ""}
            onClick={select}
          >
            <span>#</span>
            {value}
          </button>
        ))}
      </div>
    </>
  );
}
function useCloudStatusModel() {
  const cloud = useVault((state) => state.cloud);
  return { cloud };
}
function CloudStatus() {
  const { cloud } = useCloudStatusModel();
  return (
    <span>
      <i />
      {cloud ? "クラウド接続中" : "この端末に保存"}
    </span>
  );
}
function SidebarHeader({
  shared,
  currentWorkspace,
  messages,
  state,
  handleChange,
  handleClick,
  query,
  handleChange2,
  children,
}: {
  shared: ReturnType<typeof useSidebarModel>["shared"];
  currentWorkspace: ReturnType<typeof useSidebarModel>["currentWorkspace"];
  messages: ReturnType<typeof useSidebarModel>["messages"];
  state: ReturnType<typeof useSidebarModel>["state"];
  handleChange: typeof changeWorkspace;
  handleClick: ReturnType<typeof useSidebarModel>["handleClick"];
  query: ReturnType<typeof useSidebarModel>["query"];
  handleChange2: ReturnType<typeof useSidebarModel>["handleChange2"];
  children: ReactNode;
}) {
  return (
    <div className="sidebar-header">
      <div className="sidebar-brand">
        <Brand />
        {children ?? <span className="personal-label">{shared ? "SHARED" : "PERSONAL"}</span>}
      </div>
      <div className="profile">
        <span className="avatar">{currentWorkspace?.name.slice(0, 1)}</span>
        <InternationalizationProvider locale="ja-JP" messages={messages}>
          <Selector
            label="ワークスペースを切り替え"
            isLabelHidden
            containerClassName="workspace-select"
            size="md"
            variant="ghost"
            options={state.workspaces.map((w) => ({ value: w.id, label: w.name }))}
            value={state.workspaceId ?? ""}
            hasSearch
            searchPlaceholder="ワークスペースを検索"
            onChange={handleChange}
          />
        </InternationalizationProvider>
        <IconButton name="settings" label="ワークスペースの設定" onClick={handleClick} />
      </div>
      <label className="sidebar-search">
        <Icon name="search" size={17} />
        <input
          aria-label="ページを検索"
          value={query}
          onChange={handleChange2}
          placeholder="検索する…"
        />
      </label>
    </div>
  );
}
function SidebarFooter({
  openSettings,
  dark,
  toggleDark,
}: {
  openSettings: () => void;
  dark: boolean;
  toggleDark: () => void;
}) {
  return (
    <div className="sidebar-bottom">
      <button type="button" className="sidebar-footer-action" onClick={openSettings}>
        <Icon name="settings" />
        設定とセキュリティ
      </button>
      <div className="sidebar-footer-actions">
        <button type="button" className="sidebar-footer-action" onClick={lock}>
          <Icon name="lock" />
          ロック
        </button>
        <IconButton name={dark ? "sun" : "moon"} label="テーマ切り替え" onClick={toggleDark} />
      </div>
      <div className="sidebar-foot">
        <CloudStatus />
        <small>Veylo {appVersion}</small>
      </div>
    </div>
  );
}
