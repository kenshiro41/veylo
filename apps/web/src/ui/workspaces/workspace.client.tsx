import {
  Dialog,
  DialogDisclosure,
  DialogDismiss,
  FocusTrapRegion,
  Popover,
  PopoverDisclosure,
  PopoverDismiss,
  PopoverProvider,
  useDialogStore,
} from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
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
import Document from "@/ui/editor/document.client";
import { run } from "@/ui/hooks/use-async-action";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import Sidebar from "@/ui/pages/sidebar.client";
import { type OpenPanel, type Panel } from "@/ui/panel";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { RevocationRotationNotice } from "@/ui/settings/rotation-settings.client";
import { PageBreadcrumbs } from "@/ui/workspaces/page-breadcrumbs.client";
import { SidebarResize, useSidebarWidth } from "@/ui/workspaces/sidebar-resize.client";
import { type Item } from "@veylo/core";
import syncPopupStyles from "@/ui/workspaces/sync-status.module.css";
import styles from "@/ui/workspaces/workspace.module.css";

type WorkspaceProps = {
  dark: boolean;
  toggleDark: () => void;
  panel: OpenPanel;
  navigationFocus?: RefObject<HTMLButtonElement | null>;
};

const compactQuery = "(max-width: 960px)";

function useSidebarMenu() {
  const compact = useMediaQuery(compactQuery);
  const [open, setOpen] = useState(false);
  const menuOpen = compact && open;
  const store = useDialogStore({ open: menuOpen, setOpen });
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const reset = () => setOpen(false);
    media.addEventListener("change", reset);
    return () => media.removeEventListener("change", reset);
  }, []);
  return { compact, menuOpen, store, closeButton };
}

function useWorkspaceLayout(panel: WorkspaceProps["panel"]) {
  const menu = useSidebarMenu();
  const sidebar = useSidebarWidth();
  const choose = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    menu.store.hide();
  };
  const openPanel = (next: Panel) => {
    menu.store.hide();
    panel(next, menu.menuOpen || next === "settings" ? "workspace-navigation" : undefined);
  };
  const followLink = usePageLinks(choose);
  const reviewRotation = () => panel("rotation");
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.width}px`,
  };
  return { sidebar, menu, choose, openPanel, followLink, reviewRotation, style };
}
export default function Workspace({ dark, toggleDark, panel, navigationFocus }: WorkspaceProps) {
  const { sidebar, menu, choose, openPanel, followLink, reviewRotation, style } =
    useWorkspaceLayout(panel);
  const { compact, menuOpen, store, closeButton } = menu;
  const menuTrigger = compact && (
    <DialogDisclosure
      store={store}
      ref={navigationFocus}
      render={<IconButton name="menu" label="メニュー" />}
    />
  );
  return (
    <div className={styles.workspace} data-testid="workspace" style={style}>
      <aside
        className={styles.sidebarShell}
        role={compact ? "presentation" : undefined}
        aria-label={compact ? undefined : "サイドバー"}
      >
        <Dialog
          store={store}
          id="workspace-sidebar"
          role={compact ? "dialog" : "presentation"}
          aria-label={compact ? "サイドバー" : undefined}
          data-testid="sidebar"
          className={styles.sidebar}
          modal={compact}
          portal={false}
          alwaysVisible={!compact}
          unmountOnHide={false}
          focusable={compact}
          autoFocusOnShow={compact}
          autoFocusOnHide={compact}
          initialFocus={closeButton}
          backdrop={compact && <div className={styles.sidebarBackdrop} />}
        >
          <FocusTrapRegion enabled={menuOpen} className={styles.sidebarContent}>
            <Sidebar
              choose={choose}
              panel={openPanel}
              dark={dark}
              toggleDark={toggleDark}
              settingsRef={compact ? undefined : navigationFocus}
            >
              {compact && (
                <DialogDismiss
                  ref={closeButton}
                  render={<IconButton name="close" label="メニューを閉じる" />}
                />
              )}
            </Sidebar>
          </FocusTrapRegion>
        </Dialog>
      </aside>
      {!compact && <SidebarResize {...sidebar} />}
      <main className={styles.main} onClickCapture={followLink}>
        <WorkspaceDocument
          compact={compact}
          menuTrigger={menuTrigger}
          panel={panel}
          dark={dark}
          reviewRotation={reviewRotation}
          choose={choose}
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
  choose,
}: Omit<WorkspaceProps, "toggleDark" | "navigationFocus"> & {
  compact: boolean;
  menuTrigger: ReactNode;
  reviewRotation: () => void;
  choose: (item: Item) => void;
}) {
  const selectedId = useVault((state) => state.selected);
  const selected = useVault(selectDocumentItem, { compare: shallow });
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
          <PageBreadcrumbs choose={choose} />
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
  if (syncStatus === "同期しています…") return { label: syncStatus, icon: "sync" };
  if (pending) return { label: `${pending}件の未同期`, icon: "sync" };
  const icon = syncIcons[syncStatus] ?? "alert";
  return { label: syncStatus, icon };
}

const syncIcons: Record<string, string> = {
  同期済み: "check",
  この端末に保存: "note",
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
  const indicator = syncIndicator(state, online);
  const syncing = indicator.label === "同期しています…";
  return {
    ...indicator,
    spinning: indicator.icon === "sync" && (Boolean(state.unsaved) || syncing),
    canRetry: state.unsaved || (state.canSync && online),
    unsaved: state.unsaved,
    conflicts: state.conflicts,
    syncOrRetry,
    openConflicts,
  };
}
function SyncStatusTrigger({
  status,
  compact,
}: {
  status: ReturnType<typeof useSyncStatusModel>;
  compact: boolean;
}) {
  const icon = compact && status.conflicts ? "alert" : status.icon;
  const showLabel = !compact && (icon === "alert" || (icon === "sync" && !status.spinning));
  return (
    <PopoverDisclosure
      className={styles.syncStatusTrigger}
      data-testid="sync-status-button"
      aria-label={compact ? `同期ステータス（${status.label}）` : status.label}
      title={status.label}
      data-sync-icon={icon}
      data-spinning={icon === "sync" && status.spinning}
    >
      <Icon name={icon} />
      {showLabel && <span>{status.label}</span>}
    </PopoverDisclosure>
  );
}

function SyncStatus({ panel, compact }: { panel: (panel: Panel) => void; compact: boolean }) {
  const status = useSyncStatusModel(panel);
  const conflicts = status.conflicts > 0 && (
    <button type="button" className={styles.conflictChip} onClick={status.openConflicts}>
      {status.conflicts}件の競合
    </button>
  );
  return (
    <div className={styles.syncStatusGroup}>
      <PopoverProvider placement="bottom-end">
        <SyncStatusTrigger status={status} compact={compact} />
        <Popover
          aria-label="同期ステータス"
          portal={false}
          fixed
          gutter={4}
          unmountOnHide
          className={syncPopupStyles.popup}
        >
          <div className={styles.syncStatusDetails}>
            <output>{status.label}</output>
            {compact && conflicts}
            {status.canRetry && (
              <PopoverDismiss className={styles.syncStatusAction} onClick={status.syncOrRetry}>
                {status.unsaved ? "保存を再試行" : "今すぐ同期"}
              </PopoverDismiss>
            )}
            <PopoverDismiss className={styles.syncStatusAction} aria-label="同期ステータスを閉じる">
              閉じる
            </PopoverDismiss>
          </div>
        </Popover>
      </PopoverProvider>
      {!compact && conflicts}
    </div>
  );
}
