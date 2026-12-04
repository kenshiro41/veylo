import { shallow } from "@tanstack/react-store";
import {
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { useVault, add, lockVault, isWorkspaceReadOnly } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { sortedTags } from "@/ui/hooks/use-vault-selector";
import { PageTree } from "@/ui/pages/page-tree.client";
import { WorkspaceSwitcher } from "@/ui/pages/workspace-switcher.client";
import { type SidebarPanel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/pages/sidebar.module.css";

type ButtonClick = NonNullable<ComponentProps<"button">["onClick"]>;

const lock = () => run(lockVault);
const createPage = () => run(() => add());

function useSidebarModel({ choose, panel }: { choose: (item: Item) => void; panel: SidebarPanel }) {
  const readOnly = useVault(isWorkspaceReadOnly);
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((w) => w.id === state.workspaceId)?.access),
  );
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
  const openWorkspaces = (origin: HTMLButtonElement) => panel("workspaces", origin);
  const updateQuery: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setQuery(e.target.value);
  const clearQuery = () => setQuery("");
  const clearTag = () => setTag("");
  const showAllPages = () => {
    setFavorites(false);
    setTag("");
    setQuery("");
  };
  const toggleFavorites = () => setFavorites(!favorites);
  const openSettings: ButtonClick = (event) => panel("settings", event.currentTarget);
  const openDevices: ButtonClick = (event) => panel("devices", event.currentTarget);
  return {
    shared,
    readOnly,
    openWorkspaces,
    query,
    updateQuery,
    clearQuery,
    favorites,
    showAllPages,
    toggleFavorites,
    tag,
    choose,
    setTag,
    clearTag,
    openSettings,
    openDevices,
  };
}

type SidebarProps = {
  choose: (item: Item) => void;
  panel: SidebarPanel;
  dark: boolean;
  toggleDark: () => void;
  children: ReactNode;
  settingsRef?: RefObject<HTMLButtonElement | null>;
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
        <Icon name="note" />
        <span>すべてのメモ</span>
        <PageCount />
      </button>
      <button
        type="button"
        className={`${styles.navButton} ${favorites ? styles.navButtonSelected : ""}`}
        aria-pressed={favorites}
        onClick={toggleFavorites}
      >
        <Icon name="star" />
        <span>お気に入り</span>
      </button>
    </nav>
  );
}

function ActiveTagBar({ tag, clearTag }: { tag: string; clearTag: () => void }) {
  if (!tag) return null;
  return (
    <div className={styles.activeTagBar} data-testid="active-tag-filter">
      <span className={styles.activeTagLabel} title={`#${tag}`}>
        <span className={styles.tagHash} aria-hidden="true">
          #
        </span>
        <span className={styles.tagName}>{tag}</span>
      </span>
      <button type="button" className={styles.clearTagButton} onClick={clearTag}>
        解除
      </button>
    </div>
  );
}

function Sidebar({ choose, panel, dark, toggleDark, children, settingsRef }: SidebarProps) {
  const {
    readOnly,
    shared,
    openWorkspaces,
    query,
    updateQuery,
    clearQuery,
    favorites,
    showAllPages,
    toggleFavorites,
    tag,
    setTag,
    clearTag,
    openSettings,
    openDevices,
  } = useSidebarModel({ choose, panel });
  return (
    <>
      <SidebarHeader
        openWorkspaces={openWorkspaces}
        query={query}
        updateQuery={updateQuery}
        clearQuery={clearQuery}
      >
        {children}
      </SidebarHeader>
      <div className={styles.scroll} data-testid="sidebar-scroll">
        <div className={styles.navGroup}>
          <SidebarNav
            favorites={favorites}
            showAll={showAllPages}
            toggleFavorites={toggleFavorites}
          />
          <SidebarTags tag={tag} setTag={setTag} />
        </div>
        <ActiveTagBar tag={tag} clearTag={clearTag} />
        <PageTree
          query={query}
          favorites={favorites}
          tag={tag}
          shared={shared}
          readOnly={readOnly}
          choose={choose}
          onAddPage={createPage}
        />
      </div>
      <SidebarFooter
        openSettings={openSettings}
        openDevices={openDevices}
        dark={dark}
        toggleDark={toggleDark}
        settingsRef={settingsRef}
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

function useTagsToggle() {
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen((current) => !current);
  return { open, toggle };
}

function SidebarTags({ tag, setTag }: { tag: string; setTag: (tag: string) => void }) {
  const tags = useVault((state) => sortedTags(state.items), { compare: shallow });
  const { open, toggle } = useTagsToggle();
  const select = useTagSelection(tag, setTag);
  if (!tags.length) return null;
  return (
    <section className={styles.tagsSection} aria-label="タグ">
      <button
        type="button"
        className={styles.tagsToggle}
        aria-expanded={open}
        aria-controls="sidebar-tags-list"
        onClick={toggle}
      >
        <span
          className={`${styles.tagsChevron} ${open ? styles.tagsChevronOpen : ""}`}
          aria-hidden="true"
        >
          <Icon name="chevron" size={14} />
        </span>
        <span className={styles.tagsTitle}>タグ</span>
        <small className={styles.count} aria-hidden="true">
          {tags.length}
        </small>
      </button>
      {open && (
        <div id="sidebar-tags-list" className={styles.tags} data-testid="sidebar-tags">
          {tags.map((value) => (
            <button
              type="button"
              key={value}
              value={value}
              title={value}
              className={`${styles.tagButton} ${tag === value ? styles.tagButtonSelected : ""}`}
              aria-pressed={tag === value}
              onClick={select}
            >
              <span className={styles.tagHash} aria-hidden="true">
                #
              </span>
              <span className={styles.tagName}>{value}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

function useSidebarSearch({ query, clearQuery }: { query: string; clearQuery: () => void }) {
  const [searchOpen, setSearchOpen] = useState(false);
  const searchVisible = searchOpen || query.length > 0;
  const toggleRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) inputRef.current?.focus();
  }, [searchOpen]);
  const toggle = () => {
    if (searchVisible) {
      clearQuery();
      setSearchOpen(false);
      return;
    }
    setSearchOpen(true);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    if (query) {
      clearQuery();
      return;
    }
    setSearchOpen(false);
    toggleRef.current?.focus();
  };
  return { searchVisible, toggleRef, inputRef, toggle, onKeyDown };
}

function SidebarHeader({
  openWorkspaces,
  query,
  updateQuery,
  clearQuery,
  children,
}: {
  openWorkspaces: (origin: HTMLButtonElement) => void;
  query: string;
  updateQuery: NonNullable<ComponentProps<"input">["onChange"]>;
  clearQuery: () => void;
  children: ReactNode;
}) {
  const { searchVisible, toggleRef, inputRef, toggle, onKeyDown } = useSidebarSearch({
    query,
    clearQuery,
  });
  return (
    <div className={styles.header} data-testid="sidebar-header">
      <div className={styles.workspaceBar}>
        <WorkspaceSwitcher openWorkspaces={openWorkspaces} />
        <IconButton
          ref={toggleRef}
          name="search"
          size="row"
          label="検索"
          active={searchVisible}
          aria-expanded={searchVisible}
          aria-controls="sidebar-search-panel"
          onClick={toggle}
        />
        {children}
      </div>
      {searchVisible && (
        <div id="sidebar-search-panel" className={styles.searchRow}>
          <label className={styles.search} data-testid="sidebar-search">
            <Icon name="search" size={14} />
            <input
              ref={inputRef}
              aria-label="ページを検索"
              value={query}
              onChange={updateQuery}
              onKeyDown={onKeyDown}
              placeholder="検索する…"
            />
            {query && (
              <button
                type="button"
                className={styles.searchClear}
                aria-label="検索をクリア"
                onClick={clearQuery}
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </label>
        </div>
      )}
    </div>
  );
}

function PendingApprovalButton({ openDevices }: { openDevices: ButtonClick }) {
  const pendingApproval = useVault((state) => state.session?.approved === false);
  if (!pendingApproval) return null;
  return (
    <button type="button" className={styles.pendingApproval} onClick={openDevices}>
      <Icon name="alert" />
      <span>端末の承認待ち</span>
    </button>
  );
}

function SidebarFooter({
  openSettings,
  openDevices,
  dark,
  toggleDark,
  settingsRef,
}: {
  openSettings: ButtonClick;
  openDevices: ButtonClick;
  dark: boolean;
  toggleDark: () => void;
  settingsRef?: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <div className={styles.bottom} data-testid="sidebar-bottom">
      <PendingApprovalButton openDevices={openDevices} />
      <button
        ref={settingsRef}
        type="button"
        className={styles.footerAction}
        onClick={openSettings}
      >
        <Icon name="settings" />
        <span>設定とセキュリティ</span>
      </button>
      <div className={styles.footerActions}>
        <button type="button" className={styles.footerAction} onClick={lock}>
          <Icon name="lock" />
          <span>ロック</span>
        </button>
        <IconButton
          name={dark ? "sun" : "moon"}
          size="row"
          label="テーマ切り替え"
          onClick={toggleDark}
        />
      </div>
    </div>
  );
}
