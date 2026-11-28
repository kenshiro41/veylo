import { Popover, PopoverDisclosure, PopoverDismiss, PopoverProvider } from "@ariakit/react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  useVault,
  syncNow,
  retryLocalSaves,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import Document from "@/ui/editor/document.client";
import { run } from "@/ui/hooks/use-async-action";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import Sidebar from "@/ui/pages/sidebar.client";
import { type Panel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { RevocationRotationNotice } from "@/ui/settings/rotation-settings.client";
import { SidebarResize, useSidebarWidth } from "@/ui/workspaces/sidebar-resize.client";
import { type Item } from "@veylo/core";
import iconStyles from "@/ui/primitives/icon-button.module.css";
import syncPopupStyles from "@/ui/workspaces/sync-status.module.css";
import styles from "@/ui/workspaces/workspace.module.css";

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
  const menu = useSidebarMenu();
  const sidebar = useSidebarWidth();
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
  const reviewRotation = () => panel("rotation");
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.width}px`,
  };
  return { sidebar, menu, choose, openPanel, followLink, reviewRotation, style };
}
export default function Workspace({ dark, toggleDark, panel }: WorkspaceProps) {
  const { sidebar, menu, choose, openPanel, followLink, reviewRotation, style } =
    useWorkspaceLayout(panel);
  const { compact, menuOpen, menuButton, closeButton, openMenu, closeMenu } = menu;
  const menuTrigger = compact && (
    <button
      ref={menuButton}
      type="button"
      className={`icon-button ${iconStyles.iconButton}`}
      aria-label="メニュー"
      aria-controls="workspace-sidebar"
      aria-expanded={menuOpen}
      onClick={openMenu}
    >
      <Icon name="menu" />
    </button>
  );
  return (
    <div className={styles.workspace} data-testid="workspace" style={style}>
      <aside
        id="workspace-sidebar"
        data-testid="sidebar"
        className={`${styles.sidebar} ${menuOpen ? styles.sidebarShown : ""}`}
      >
        <Sidebar choose={choose} panel={openPanel} dark={dark} toggleDark={toggleDark}>
          {menuOpen ? (
            <button
              ref={closeButton}
              type="button"
              className={`icon-button ${iconStyles.iconButton}`}
              aria-label="メニューを閉じる"
              onClick={closeMenu}
            >
              <Icon name="close" />
            </button>
          ) : null}
        </Sidebar>
      </aside>
      {!compact && <SidebarResize {...sidebar} />}
      {menuOpen && (
        <button
          type="button"
          className={styles.sidebarBackdrop}
          aria-hidden="true"
          tabIndex={-1}
          onClick={closeMenu}
        />
      )}
      <main className={styles.main} inert={menuOpen} onClickCapture={followLink}>
        <WorkspaceDocument
          compact={compact}
          menuTrigger={menuTrigger}
          panel={panel}
          dark={dark}
          reviewRotation={reviewRotation}
        />
      </main>
    </div>
  );
}
function selectDocumentItem(state: ReturnType<typeof useVault.getState>) {
  const selected = state.items.find((item) => item.id === state.selected);
  if (!selected) return;
  const { id, title, icon, favorite, parentId } = selected;
  return { id, title, icon, favorite, parentId };
}
function WorkspaceDocument({
  compact,
  menuTrigger,
  panel,
  dark,
  reviewRotation,
}: Omit<WorkspaceProps, "toggleDark"> & {
  compact: boolean;
  menuTrigger: ReactNode;
  reviewRotation: () => void;
}) {
  const selectedId = useVault((state) => state.selected);
  const selected = useVault(useShallow(selectDocumentItem));
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((workspace) => workspace.id === state.workspaceId)?.access),
  );
  return (
    <>
      <header className={styles.topbar} data-testid="topbar">
        <div className={styles.breadcrumbs} data-testid="breadcrumbs">
          {menuTrigger}
          <IconTooltip
            name="lock"
            label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
          />
          <span className={styles.breadcrumbSeparator} aria-hidden="true">
            <Icon name="chevron" size={13} />
          </span>
          <span className={styles.breadcrumbCurrent}>{selected?.title || "ワークスペース"}</span>
        </div>
        <SyncStatus panel={panel} compact={compact} />
      </header>
      <RevocationRotationNotice onReview={reviewRotation} />
      <Document item={selected} missing={selectedId !== null} dark={dark} panel={panel} />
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
    <button type="button" className={styles.conflictChip} onClick={status.openConflicts}>
      {status.conflicts}件の競合
    </button>
  );
  if (compact)
    return (
      <PopoverProvider placement="bottom-end">
        <PopoverDisclosure
          className={`icon-button ${styles.syncStatusTrigger} ${iconStyles.iconButton}`}
          aria-label={`同期ステータス（${status.label}）`}
        >
          <Icon name={status.conflicts ? "alert" : status.icon} />
        </PopoverDisclosure>
        <Popover
          aria-label="同期ステータス"
          portal={false}
          fixed
          gutter={4}
          className={syncPopupStyles.popup}
        >
          <div className={styles.syncStatusDetails}>
            <output>{status.label}</output>
            {conflicts}
            {status.canRetry && (
              <button
                type="button"
                className={styles.syncStatusAction}
                onClick={status.syncOrRetry}
              >
                {status.unsaved ? "保存を再試行" : "今すぐ同期"}
              </button>
            )}
            <PopoverDismiss className={styles.syncStatusAction} aria-label="同期ステータスを閉じる">
              閉じる
            </PopoverDismiss>
          </div>
        </Popover>
      </PopoverProvider>
    );
  return (
    <div className={styles.desktopSyncStatus}>
      <button
        type="button"
        className={styles.syncButton}
        data-testid="sync-status-button"
        disabled={!status.canRetry}
        onClick={status.syncOrRetry}
      >
        <Icon name={status.icon} size={14} />
        <span>{status.label}</span>
      </button>
      {conflicts}
    </div>
  );
}
