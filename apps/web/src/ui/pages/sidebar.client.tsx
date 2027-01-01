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
import { showDailyNote } from "@/ui/pages/daily-note.client";
import { PageTree } from "@/ui/pages/page-tree.client";
import { ActiveTagBar, SidebarTags } from "@/ui/pages/sidebar-tags.client";
import { TemplateList } from "@/ui/pages/template-list.client";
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
  const [tags, setTags] = useState<string[]>([]);
  const openWorkspaces = (origin: HTMLButtonElement) => panel("workspaces", origin);
  const updateQuery: NonNullable<ComponentProps<"input">["onChange"]> = (e) =>
    setQuery(e.target.value);
  const clearQuery = () => setQuery("");
  const clearTags = () => setTags([]);
  const tagTriggerRef = useRef<HTMLButtonElement>(null);
  const allNotesRef = useRef<HTMLButtonElement>(null);
  const manageTags = () => {
    if (tagTriggerRef.current) panel("tags", tagTriggerRef.current);
  };
  const clearActiveTag: ButtonClick = (event) => {
    const tag = event.currentTarget.value;
    (tagTriggerRef.current ?? allNotesRef.current)?.focus();
    setTags(tag ? tags.filter((value) => value !== tag) : []);
  };
  const showAllPages = () => {
    setFavorites(false);
    clearTags();
    setQuery("");
  };
  const toggleFavorites = () => setFavorites(!favorites);
  const openOffline: ButtonClick = (event) => panel("offline", event.currentTarget);
  const openTrash: ButtonClick = (event) => panel("trash", event.currentTarget);
  const openSettings: ButtonClick = (event) => panel("settings", event.currentTarget);
  const openDevices: ButtonClick = (event) => panel("devices", event.currentTarget);
  const deletePage = (item: Item, origin: HTMLButtonElement) => panel("delete", origin, item.id);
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
    tags,
    choose,
    setTags,
    clearTags,
    tagTriggerRef,
    manageTags,
    allNotesRef,
    clearActiveTag,
    openOffline,
    openTrash,
    openSettings,
    openDevices,
    deletePage,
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
  dailyNote,
  openOffline,
  openTrash,
  allNotesRef,
}: {
  allNotesRef: RefObject<HTMLButtonElement | null>;
  favorites: boolean;
  showAll: () => void;
  toggleFavorites: () => void;
  dailyNote: ButtonClick | undefined;
  openOffline: ButtonClick;
  openTrash: ButtonClick;
}) {
  return (
    <nav className={styles.nav} aria-label="保管庫">
      <button
        ref={allNotesRef}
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
      {dailyNote && (
        <button type="button" className={styles.navButton} onClick={dailyNote}>
          <Icon name="calendar" />
          <span>今日のノート</span>
        </button>
      )}
      <button
        type="button"
        className={styles.navButton}
        onClick={openOffline}
        aria-haspopup="dialog"
      >
        <Icon name="download" />
        <span>オフライン利用</span>
      </button>
      <button type="button" className={styles.navButton} onClick={openTrash} aria-haspopup="dialog">
        <Icon name="trash" />
        <span>ゴミ箱</span>
      </button>
    </nav>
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
    tags,
    setTags,
    clearTags,
    tagTriggerRef,
    manageTags,
    allNotesRef,
    clearActiveTag,
    openOffline,
    openTrash,
    openSettings,
    openDevices,
    deletePage,
  } = useSidebarModel({ choose, panel });
  const dailyNote: ButtonClick = (event) => {
    panel(null, event.currentTarget);
    showDailyNote();
  };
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
            dailyNote={readOnly ? undefined : dailyNote}
            openOffline={openOffline}
            openTrash={openTrash}
            showAll={showAllPages}
            toggleFavorites={toggleFavorites}
            allNotesRef={allNotesRef}
          />
          <TemplateList choose={choose} panel={panel} readOnly={readOnly} />
          <SidebarTags
            manage={manageTags}
            tags={tags}
            setTags={setTags}
            clearTags={clearTags}
            triggerRef={tagTriggerRef}
          />
        </div>
        <ActiveTagBar tags={tags} clearTag={clearActiveTag} />
        <PageTree
          query={query}
          favorites={favorites}
          tags={tags}
          shared={shared}
          readOnly={readOnly}
          choose={choose}
          onAddPage={createPage}
          onDeletePage={deletePage}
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
  const clear = () => {
    clearQuery();
    setSearchOpen(true);
    inputRef.current?.focus();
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
  return { searchVisible, toggleRef, inputRef, toggle, clear, onKeyDown };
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
  const { searchVisible, toggleRef, inputRef, toggle, clear, onKeyDown } = useSidebarSearch({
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
          <div className={styles.search} data-testid="sidebar-search">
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
                onClick={clear}
              >
                <Icon name="close" size={14} />
              </button>
            )}
          </div>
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
