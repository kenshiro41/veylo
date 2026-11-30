import { shallow } from "@tanstack/react-store";
import { type ComponentProps, type ReactNode, type RefObject, useState } from "react";
import {
  useVault,
  add,
  switchWorkspace,
  lockVault,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { PageTree } from "@/ui/pages/page-tree.client";
import { type SidebarPanel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { SearchSelect } from "@/ui/primitives/select.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { type Item } from "@veylo/core";
import { version as appVersion } from "../../../../../package.json";
import styles from "@/ui/pages/sidebar.module.css";

type ButtonClick = NonNullable<ComponentProps<"button">["onClick"]>;

const lock = () => run(lockVault);
const createPage = () => run(() => add());
const changeWorkspace: ComponentProps<typeof SearchSelect>["onChange"] = (value) =>
  run(() => switchWorkspace(value));
function useSidebarModel({ choose, panel }: { choose: (item: Item) => void; panel: SidebarPanel }) {
  const readOnly = useVault(isWorkspaceReadOnly);
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((w) => w.id === state.workspaceId)?.access),
  );
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
  const openWorkspaces: ButtonClick = (event) => panel("workspaces", event.currentTarget);
  const updateQuery: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setQuery(e.target.value);
  const showAllPages = () => {
    setFavorites(false);
    setTag("");
    setQuery("");
  };
  const toggleFavorites = () => setFavorites(!favorites);
  const openImport: ButtonClick = (event) => panel("import", event.currentTarget);
  const openSettings: ButtonClick = (event) => panel("settings", event.currentTarget);
  return {
    shared,
    readOnly,
    openWorkspaces,
    query,
    updateQuery,
    favorites,
    showAllPages,
    toggleFavorites,
    openImport,
    tag,
    choose,
    setTag,
    openSettings,
  };
}
type SidebarProps = {
  choose: (item: Item) => void;
  panel: SidebarPanel;
  dark: boolean;
  toggleDark: () => void;
  children: ReactNode;
  settingsRef?: RefObject<HTMLButtonElement | null>;
  resizeControl?: ReactNode;
};
function PageCount() {
  const count = useVault((state) => state.items.length);
  return <small className={styles.count}>{count}</small>;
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
    <nav className={styles.nav} aria-label="保管庫">
      <button
        type="button"
        className={`${styles.navButton} ${!favorites ? styles.navButtonSelected : ""}`}
        aria-pressed={!favorites}
        onClick={showAll}
      >
        <Icon name="note" size={15} />
        <span>すべてのメモ</span>
        <PageCount />
      </button>
      <button
        type="button"
        className={`${styles.navButton} ${favorites ? styles.navButtonSelected : ""}`}
        aria-pressed={favorites}
        onClick={toggleFavorites}
      >
        <Icon name="star" size={15} />
        <span>お気に入り</span>
      </button>
    </nav>
  );
}
function SidebarPageHeading({
  favorites,
  shared,
  readOnly,
  openImport,
}: {
  favorites: boolean;
  shared: boolean;
  readOnly: boolean;
  openImport: ButtonClick;
}) {
  return (
    <div className={styles.sectionHeader} data-testid="sidebar-section-title">
      {favorites ? (
        <span>お気に入り</span>
      ) : (
        <IconTooltip
          name="lock"
          label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
        />
      )}
      {!readOnly && (
        <div className={styles.sectionActions}>
          <IconButton
            name="download"
            label="Notionからインポート"
            className={styles.sectionActionButton}
            onClick={openImport}
          />
          <IconButton
            name="plus"
            label="ページを追加"
            className={styles.sectionActionButton}
            onClick={createPage}
          />
        </div>
      )}
    </div>
  );
}

function Sidebar({
  choose,
  panel,
  dark,
  toggleDark,
  children,
  settingsRef,
  resizeControl,
}: SidebarProps) {
  const {
    readOnly,
    shared,
    openWorkspaces,
    query,
    updateQuery,
    favorites,
    showAllPages,
    toggleFavorites,
    openImport,
    tag,
    setTag,
    openSettings,
  } = useSidebarModel({ choose, panel });
  return (
    <>
      <SidebarHeader openWorkspaces={openWorkspaces} query={query} updateQuery={updateQuery}>
        {children}
      </SidebarHeader>
      <div className={styles.scroll} data-testid="sidebar-scroll">
        <SidebarNav
          favorites={favorites}
          showAll={showAllPages}
          toggleFavorites={toggleFavorites}
        />
        <SidebarPageHeading
          favorites={favorites}
          shared={shared}
          readOnly={readOnly}
          openImport={openImport}
        />
        <PageTree
          query={query}
          favorites={favorites}
          tag={tag}
          choose={choose}
          readOnly={readOnly}
        />
        {!readOnly && (
          <button type="button" className={styles.newPage} onClick={createPage}>
            <Icon name="plus" size={15} />
            新しいページ
          </button>
        )}
      </div>
      <SidebarTags tag={tag} setTag={setTag} />
      <SidebarFooter
        openSettings={openSettings}
        dark={dark}
        toggleDark={toggleDark}
        settingsRef={settingsRef}
        resizeControl={resizeControl}
      />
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
      <div className={styles.tagsHeader}>
        <span>タグ</span>
        {tag && (
          <button type="button" className={styles.clearTagButton} onClick={select}>
            解除
          </button>
        )}
      </div>
      <div className={styles.tags} data-testid="sidebar-tags">
        {tags.map((value) => (
          <button
            type="button"
            key={value}
            value={value}
            className={`${styles.tagButton} ${tag === value ? styles.tagButtonSelected : ""}`}
            aria-pressed={tag === value}
            onClick={select}
          >
            <span className={styles.tagHash}>#</span>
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
    <span className={styles.cloudStatus}>
      <span className={styles.statusDot} aria-hidden="true" />
      {label}
    </span>
  );
}
function WorkspacePicker({
  openWorkspaces,
  children,
}: {
  openWorkspaces: ButtonClick;
  children: ReactNode;
}) {
  const state = useVault(
    (candidateState) => ({
      workspaces: candidateState.workspaces,
      workspaceId: candidateState.workspaceId,
    }),
    { compare: shallow },
  );
  const currentWorkspace = state.workspaces.find((w) => w.id === state.workspaceId);
  return (
    <div className={styles.workspaceBar}>
      <span className={styles.workspaceMark} aria-hidden="true">
        {currentWorkspace?.name.slice(0, 1)}
      </span>
      <SearchSelect
        label="ワークスペースを切り替え"
        className={styles.workspaceSelect}
        options={state.workspaces.map((w) => ({ value: w.id, label: w.name }))}
        value={state.workspaceId ?? ""}
        searchLabel="ワークスペースを検索"
        onChange={changeWorkspace}
      />
      <IconButton name="settings" label="ワークスペースの設定" onClick={openWorkspaces} />
      {children}
    </div>
  );
}
function SidebarHeader({
  openWorkspaces,
  query,
  updateQuery,
  children,
}: {
  openWorkspaces: ButtonClick;
  query: string;
  updateQuery: NonNullable<ComponentProps<"input">["onChange"]>;
  children: ReactNode;
}) {
  return (
    <div className={styles.header} data-testid="sidebar-header">
      <WorkspacePicker openWorkspaces={openWorkspaces}>{children}</WorkspacePicker>
      <label className={styles.search} data-testid="sidebar-search">
        <Icon name="search" size={15} />
        <input
          aria-label="ページを検索"
          value={query}
          onChange={updateQuery}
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
  settingsRef,
  resizeControl,
}: {
  openSettings: ButtonClick;
  dark: boolean;
  toggleDark: () => void;
  settingsRef?: RefObject<HTMLButtonElement | null>;
  resizeControl?: ReactNode;
}) {
  return (
    <div className={styles.bottom} data-testid="sidebar-bottom">
      <button
        ref={settingsRef}
        type="button"
        className={styles.footerAction}
        onClick={openSettings}
      >
        <Icon name="settings" size={15} />
        設定とセキュリティ
      </button>
      <div className={styles.footerActions}>
        <button type="button" className={styles.footerAction} onClick={lock}>
          <Icon name="lock" size={15} />
          ロック
        </button>
        {resizeControl}
        <IconButton name={dark ? "sun" : "moon"} label="テーマ切り替え" onClick={toggleDark} />
      </div>
      <div className={styles.foot}>
        <CloudStatus />
        <small className={styles.version}>Veylo {appVersion}</small>
      </div>
    </div>
  );
}
