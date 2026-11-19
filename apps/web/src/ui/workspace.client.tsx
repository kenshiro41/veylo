import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { type Panel } from "./panel";
import { type Item, orderedPages } from "@veylo/core";
import { useShallow } from "zustand/react/shallow";
import { ResizeHandle, useResizable, percent } from "@astryxdesign/core/Resizable";
import { pixel } from "@astryxdesign/core/Resizable/utils";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Popover } from "@astryxdesign/core/Popover";
import {
  useVault,
  syncNow,
  retryLocalSaves,
  isWorkspaceReadOnly,
} from "../application/vault.client";
import { SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import { usePageLinks } from "./use-page-links";
import Sidebar from "./sidebar.client";
import Document from "./document.client";

type WorkspaceProps = {
  dark: boolean;
  toggleDark: () => void;
  panel: (panel: Panel) => void;
};

function useSidebarMenu() {
  const compact = useMediaQuery("(max-width: 960px)");
  const [open, setOpen] = useState(false);
  const menuOpen = compact && open;
  const menuButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const closeMenu = () => setOpen(false);
  const openMenu = () => setOpen(true);
  useEffect(() => {
    if (!menuOpen) return;
    const trigger = menuButton.current;
    closeButton.current?.focus();
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setOpen(false);
    };
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("keydown", dismiss);
      if (document.activeElement === document.body) trigger?.focus({ preventScroll: true });
    };
  }, [menuOpen]);
  return { compact, menuOpen, menuButton, closeButton, openMenu, closeMenu };
}

function useWorkspaceLayout(panel: WorkspaceProps["panel"]) {
  const items = useVault((state) => state.items);
  const pages = orderedPages(items);
  const tags = Array.from(new Set(items.flatMap((page) => page.tags))).toSorted();
  const menu = useSidebarMenu();
  const sidebar = useResizable({
    defaultSize: 272,
    minSize: 200,
    maxSize: percent(45, { min: pixel(200) }),
    autoSaveId: "veylo-sidebar",
  });
  const choose = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    menu.closeMenu();
  };
  const openPanel = (next: Panel) => {
    menu.closeMenu();
    panel(next);
  };
  const followLink = usePageLinks(choose);
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.size}px`,
  };
  return { sidebar, menu, pages, tags, choose, openPanel, followLink, style };
}
export default function Workspace({ dark, toggleDark, panel }: WorkspaceProps) {
  const { sidebar, menu, pages, tags, choose, openPanel, followLink, style } =
    useWorkspaceLayout(panel);
  const { compact, menuOpen, menuButton, closeButton, openMenu, closeMenu } = menu;
  const menuTrigger = compact && (
    <button
      ref={menuButton}
      type="button"
      className="icon-button"
      aria-label="メニュー"
      aria-controls="workspace-sidebar"
      aria-expanded={menuOpen}
      onClick={openMenu}
    >
      <Icon name="menu" />
    </button>
  );
  return (
    <div className="workspace" style={style}>
      <aside id="workspace-sidebar" className={`sidebar ${menuOpen ? "shown" : ""}`}>
        <Sidebar
          pages={pages}
          tags={tags}
          choose={choose}
          panel={openPanel}
          dark={dark}
          toggleDark={toggleDark}
        >
          {menuOpen ? (
            <button
              ref={closeButton}
              type="button"
              className="icon-button"
              aria-label="メニューを閉じる"
              onClick={closeMenu}
            >
              <Icon name="close" />
            </button>
          ) : null}
        </Sidebar>
      </aside>
      <ResizeHandle
        position="overlay"
        pillPlacement="end"
        resizable={sidebar}
        className="sidebar-resize"
        label="サイドバーの幅を変更"
        isAlwaysVisible={false}
      />
      {menuOpen && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-hidden="true"
          tabIndex={-1}
          onClick={closeMenu}
        />
      )}
      <main className="main" inert={menuOpen} onClickCapture={followLink}>
        <WorkspaceDocument
          compact={compact}
          menuTrigger={menuTrigger}
          panel={panel}
          dark={dark}
          pages={pages}
          tags={tags}
        />
      </main>
    </div>
  );
}
function WorkspaceDocument({
  compact,
  menuTrigger,
  panel,
  dark,
  pages,
  tags,
}: Omit<WorkspaceProps, "toggleDark"> & {
  compact: boolean;
  menuTrigger: ReactNode;
  pages: Item[];
  tags: string[];
}) {
  const selectedId = useVault((state) => state.selected);
  const selected = useVault((state) => state.items.find((item) => item.id === state.selected));
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((workspace) => workspace.id === state.workspaceId)?.access),
  );
  return (
    <>
      <header className="topbar">
        <div className="breadcrumbs">
          {menuTrigger}
          <SecurityIcon
            name="lock"
            label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
          />
          <Icon name="chevron" size={13} />
          <span className="breadcrumb-current">{selected?.title || "ワークスペース"}</span>
        </div>
        <SyncStatus panel={panel} compact={compact} />
      </header>
      <Document
        item={selected}
        missing={selectedId !== null}
        pages={pages}
        tags={tags}
        dark={dark}
        panel={panel}
      />
    </>
  );
}

function subscribeToOnlineStatus(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

function syncIndicator(
  {
    unsaved,
    saveFailed,
    pending,
    syncStatus,
  }: Pick<
    ReturnType<typeof useVault.getState>,
    "unsaved" | "saveFailed" | "pending" | "syncStatus"
  >,
  online: boolean,
) {
  if (unsaved)
    return saveFailed
      ? { label: "この端末への保存に失敗", icon: "alert" }
      : { label: "この端末に保存しています…", icon: "sync" };
  if (!online) return { label: "オフライン", icon: "alert" };
  if (pending) return { label: `${pending}件の未同期`, icon: "sync" };
  const icon = syncIcons[syncStatus] ?? "alert";
  return { label: syncStatus, icon };
}

const syncIcons: Record<string, string> = {
  同期済み: "check",
  この端末に保存: "note",
  "同期しています…": "sync",
};

function useSyncStatusModel(panel: WorkspaceProps["panel"]) {
  const state = useVault(
    useShallow((candidateState) => ({
      canSync: candidateState.session?.approved && !candidateState.pendingKeys,
      pending: candidateState.pending,
      unsaved: candidateState.unsaved,
      saveFailed: candidateState.saveFailed,
      conflicts: isWorkspaceReadOnly(candidateState) ? 0 : candidateState.conflicts,
      syncStatus: candidateState.syncStatus,
    })),
  );
  const online = useSyncExternalStore(
    subscribeToOnlineStatus,
    () => navigator.onLine,
    () => true,
  );
  const syncOrRetry = () => run(state.unsaved ? retryLocalSaves : syncNow);
  const openConflicts = () => panel("conflicts");
  return {
    ...syncIndicator(state, online),
    canRetry: state.unsaved || (state.canSync && online),
    unsaved: state.unsaved,
    conflicts: state.conflicts,
    syncOrRetry,
    openConflicts,
  };
}
function SyncStatus({ panel, compact }: { panel: (panel: Panel) => void; compact: boolean }) {
  const status = useSyncStatusModel(panel);
  const conflicts = status.conflicts > 0 && (
    <button type="button" className="conflict-chip" onClick={status.openConflicts}>
      {status.conflicts}件の競合
    </button>
  );
  if (compact)
    return (
      <Popover
        label="同期ステータス"
        closeButtonLabel="同期ステータスを閉じる"
        alignment="end"
        content={
          <div className="sync-status-details">
            <output>{status.label}</output>
            {conflicts}
            {status.canRetry && (
              <button type="button" className="text-button" onClick={status.syncOrRetry}>
                {status.unsaved ? "保存を再試行" : "今すぐ同期"}
              </button>
            )}
          </div>
        }
      >
        <button
          type="button"
          className="icon-button sync-status-trigger"
          aria-label={`同期ステータス（${status.label}）`}
        >
          <Icon name={status.conflicts ? "alert" : status.icon} />
        </button>
      </Popover>
    );
  return (
    <div className="desktop-sync-status">
      <button type="button" className="sync-button" onClick={status.syncOrRetry}>
        <Icon name={status.icon} size={14} />
        <span>{status.label}</span>
      </button>
      {conflicts}
    </div>
  );
}
