const lock = () => run(lockVault);
const createPage = () => run(() => add());
const changeWorkspace: NonNullable<ComponentProps<typeof Selector>["onChange"]> = (value: string) =>
  run(() => switchWorkspace(value));
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import { Selector } from "@astryxdesign/core/Selector";
import { shallow } from "@tanstack/react-store";
import { type ComponentProps, type ReactNode, useState } from "react";
import {
  useVault,
  add,
  switchWorkspace,
  lockVault,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { Brand, IconButton, SecurityIcon } from "@/ui/components.client";
import { run } from "@/ui/hooks/use-async-action";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { Icon } from "@/ui/icon";
import { PageTree } from "@/ui/pages/page-tree.client";
import { type Panel } from "@/ui/panel";
import { type Item } from "@veylo/core";
import { version as appVersion } from "../../../../../package.json";
const messages = { "ja-JP": jaJP };
function useSidebarModel({
  choose,
  panel,
}: {
  choose: (item: Item) => void;
  panel: (panel: Panel) => void;
}) {
  const readOnly = useVault(isWorkspaceReadOnly);
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((w) => w.id === state.workspaceId)?.access),
  );
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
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
    readOnly,
    handleClick,
    query,
    handleChange2,
    favorites,
    handleClick2,
    handleClick3,
    handleClick4,
    tag,
    choose,
    setTag,
    handleClick7,
  };
}
type SidebarProps = {
  choose: (item: Item) => void;
  panel: (panel: Panel) => void;
  dark: boolean;
  toggleDark: () => void;
  children: ReactNode;
};
function PageCount() {
  const count = useVault((state) => state.items.length);
  return <small>{count}</small>;
}
function SidebarNav({
  favorites,
  showAll,
  toggleFavorites,
}: {
  favorites: boolean;
  showAll: () => void;
  toggleFavorites: () => void;
}) {
  return (
    <nav className="vault-nav" aria-label="保管庫">
      <button
        type="button"
        className={!favorites ? "selected" : ""}
        aria-pressed={!favorites}
        onClick={showAll}
      >
        <Icon name="note" />
        <span>すべてのメモ</span>
        <PageCount />
      </button>
      <button
        type="button"
        className={favorites ? "selected" : ""}
        aria-pressed={favorites}
        onClick={toggleFavorites}
      >
        <Icon name="star" />
        <span>お気に入り</span>
      </button>
    </nav>
  );
}
function Sidebar({ choose, panel, dark, toggleDark, children }: SidebarProps) {
  const {
    readOnly,
    shared,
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
  } = useSidebarModel({ choose, panel });
  return (
    <>
      <SidebarHeader
        shared={shared}
        handleClick={handleClick}
        query={query}
        handleChange2={handleChange2}
      >
        {children}
      </SidebarHeader>
      <div className="sidebar-scroll">
        <SidebarNav favorites={favorites} showAll={handleClick2} toggleFavorites={handleClick3} />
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
      <SidebarTags tag={tag} setTag={setTag} />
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
function SidebarTags({ tag, setTag }: { tag: string; setTag: (tag: string) => void }) {
  const tags = useVault((state) => sortedTags(state.items), { compare: shallow });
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
            aria-pressed={tag === value}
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
function CloudStatus() {
  const approved = useVault((state) => state.session?.approved);
  const label =
    approved === undefined ? "この端末に保存" : approved ? "クラウド接続中" : "端末の承認待ち";
  return (
    <span>
      <i />
      {label}
    </span>
  );
}
function WorkspacePicker({ handleClick }: { handleClick: () => void }) {
  const state = useVault(
    (candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
    }),
    { compare: shallow },
  );
  const currentWorkspace = state.workspaces.find((w) => w.id === state.workspaceId);
  return (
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
          onChange={changeWorkspace}
        />
      </InternationalizationProvider>
      <IconButton name="settings" label="ワークスペースの設定" onClick={handleClick} />
    </div>
  );
}
function SidebarHeader({
  shared,
  handleClick,
  query,
  handleChange2,
  children,
}: {
  shared: boolean;
  handleClick: () => void;
  query: string;
  handleChange2: NonNullable<ComponentProps<"input">["onChange"]>;
  children: ReactNode;
}) {
  return (
    <div className="sidebar-header">
      <div className="sidebar-brand">
        <Brand />
        {children ?? <span className="personal-label">{shared ? "SHARED" : "PERSONAL"}</span>}
      </div>
      <WorkspacePicker handleClick={handleClick} />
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
