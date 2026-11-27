import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Popover } from "@astryxdesign/core/Popover";
import { ResizeHandle, useResizable, percent } from "@astryxdesign/core/Resizable";
import { pixel } from "@astryxdesign/core/Resizable/utils";
import { shallow } from "@tanstack/react-store";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  useVault,
  syncNow,
  retryLocalSaves,
  isWorkspaceReadOnly,
} from "@/application/vault.client";
import { SecurityIcon } from "@/ui/components.client";
import Document from "@/ui/editor/document.client";
import { run } from "@/ui/hooks/use-async-action";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import { Icon } from "@/ui/icon";
import Sidebar from "@/ui/pages/sidebar.client";
import { type Panel } from "@/ui/panel";
import { RevocationRotationNotice } from "@/ui/settings/rotation-settings.client";
import { type Item } from "@veylo/core";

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
  const reviewRotation = () => panel("rotation");
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.size}px`,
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
        <Sidebar choose={choose} panel={openPanel} dark={dark} toggleDark={toggleDark}>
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
  const selected = useVault(selectDocumentItem, { compare: shallow });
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
    (candidateState) => ({
      canSync: candidateState.session?.approved && !candidateState.pendingKeys,
      pending: candidateState.pending,
      unsaved: candidateState.unsaved,
      saveFailed: candidateState.saveFailed,
      conflicts: isWorkspaceReadOnly(candidateState) ? 0 : candidateState.conflicts,
      syncStatus: candidateState.syncStatus,
    }),
    { compare: shallow },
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
      <button
        type="button"
        className="sync-button"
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
