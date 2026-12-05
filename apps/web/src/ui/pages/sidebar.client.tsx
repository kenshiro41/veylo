import { useComboboxContext } from "@ariakit/react";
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
import { SearchSelect } from "@/ui/primitives/select.client";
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
  const tagTriggerRef = useRef<HTMLButtonElement>(null);
  const allNotesRef = useRef<HTMLButtonElement>(null);
  const clearActiveTag = () => {
    (tagTriggerRef.current ?? allNotesRef.current)?.focus();
    clearTag();
  };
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
    tagTriggerRef,
    allNotesRef,
    clearActiveTag,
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
  allNotesRef,
}: {
  allNotesRef: RefObject<HTMLButtonElement | null>;
  favorites: boolean;
  showAll: () => void;
  toggleFavorites: () => void;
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
    tagTriggerRef,
    allNotesRef,
    clearActiveTag,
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
            allNotesRef={allNotesRef}
          />
          <SidebarTags tag={tag} setTag={setTag} clearTag={clearTag} triggerRef={tagTriggerRef} />
        </div>
        <ActiveTagBar tag={tag} clearTag={clearActiveTag} />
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

function useClearTagAction(clearTag: () => void) {
  const combobox = useComboboxContext();
  const handleClear = () => {
    combobox?.hide();
    clearTag();
  };
  return handleClear;
}

function ClearTagFooter({ clearTag }: { clearTag: () => void }) {
  const handleClear = useClearTagAction(clearTag);
  return (
    <div className={styles.tagsFooter}>
      <button type="button" className={styles.tagsFooterAction} onClick={handleClear}>
        タグフィルターを解除
      </button>
    </div>
  );
}

function SidebarTags({
  tag,
  setTag,
  clearTag,
  triggerRef,
}: {
  triggerRef: RefObject<HTMLButtonElement | null>;
  tag: string;
  setTag: (tag: string) => void;
  clearTag: () => void;
}) {
  const tags = useVault((state) => sortedTags(state.items), { compare: shallow });
  if (!tags.length) return null;
  const options = tags.map((value) => ({ value, label: value }));
  const leading = (
    <span className={styles.tagHash} aria-hidden="true">
      #
    </span>
  );
  const trailing = (
    <small className={styles.count} aria-hidden="true">
      {tags.length}
    </small>
  );
  const footer = tag ? <ClearTagFooter clearTag={clearTag} /> : undefined;
  return (
    <SearchSelect
      className={styles.tagsSelect}
      label="タグで絞り込み"
      searchLabel="タグフィルターを検索"
      triggerVariant="ghost"
      triggerRef={triggerRef}
      triggerLeading={leading}
      triggerText="タグ"
      triggerTrailing={trailing}
      options={options}
      value={tag}
      onChange={setTag}
      footer={footer}
    />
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
