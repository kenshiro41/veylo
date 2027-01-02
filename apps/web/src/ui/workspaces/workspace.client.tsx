import {
  Dialog,
  DialogDisclosure,
  DialogDismiss,
  FocusTrapRegion,
  useDialogStore,
} from "@ariakit/react";
import { shallow } from "@tanstack/react-store";
import {
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { isWorkspaceReadOnly, useVault } from "@/application/vault.client";
import Document from "@/ui/editor/document.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import { useVirtualKeyboardOpen } from "@/ui/hooks/use-visual-viewport";
import { isDailyNoteShortcut, isShortcutHelpKey } from "@/ui/keyboard-shortcuts";
import { showDailyNote } from "@/ui/pages/daily-note.client";
import { isQuickOpenShortcut, quickOpenShortcutHint } from "@/ui/pages/quick-open-model";
import Sidebar from "@/ui/pages/sidebar.client";
import { type OpenPanel, type SidebarPanel } from "@/ui/panel";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { RevocationRotationNotice } from "@/ui/settings/rotation-settings.client";
import { PageBreadcrumbs } from "@/ui/workspaces/page-breadcrumbs.client";
import { SidebarResize, useSidebarWidth } from "@/ui/workspaces/sidebar-resize.client";
import { useSidebarSwipe } from "@/ui/workspaces/sidebar-swipe.client";
import { SyncStatus } from "@/ui/workspaces/sync-status.client";
import { type Item } from "@veylo/core";
import { WorkspaceMentionDirectory } from "./workspace-mention-directory.client";
import styles from "@/ui/workspaces/workspace.module.css";

type WorkspaceProps = {
  dark: boolean;
  toggleDark: () => void;
  panel: OpenPanel;
  navigationFocus?: RefObject<HTMLButtonElement | null>;
  quickOpenOpen?: boolean;
  overlayBusy?: boolean;
};

const compactQuery = "(max-width: 960px)";

function useSidebarMenu() {
  const compact = useMediaQuery(compactQuery);
  const [open, setOpen] = useState(false);
  const menuOpen = compact && open;
  const store = useDialogStore({ open: menuOpen, setOpen });
  const closeButton = useRef<HTMLButtonElement>(null);
  const skipFocusOnHide = useRef(false);
  const hideForPanel = () => {
    if (!menuOpen) return;
    skipFocusOnHide.current = true;
    store.hide();
  };
  const autoFocusOnHide = () => {
    if (skipFocusOnHide.current) {
      skipFocusOnHide.current = false;
      return false;
    }
    return compact;
  };
  useEffect(() => {
    if (menuOpen) skipFocusOnHide.current = false;
  }, [menuOpen]);
  useEffect(() => {
    const media = window.matchMedia(compactQuery);
    const reset = () => setOpen(false);
    media.addEventListener("change", reset);
    return () => media.removeEventListener("change", reset);
  }, []);
  return {
    compact,
    menuOpen,
    store,
    closeButton,
    hideForPanel,
    autoFocusOnHide: compact ? autoFocusOnHide : false,
  };
}

function hasBlockingModalDialog() {
  const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  return Array.from(dialogs).some((el) => el.getAttribute("data-testid") !== "sidebar");
}

function useWorkspaceShortcuts({
  quickOpenOpen,
  overlayBusy,
  hideForPanel,
  panel,
}: {
  quickOpenOpen: boolean;
  overlayBusy: boolean;
  hideForPanel: () => void;
  panel: OpenPanel;
}) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const help = isShortcutHelpKey(event);
      const daily = isDailyNoteShortcut(event);
      if (!help && !daily && !isQuickOpenShortcut(event)) return;
      if ((help || daily) && quickOpenOpen) return;
      if (daily && isWorkspaceReadOnly(useVault.getState())) return;
      if (quickOpenOpen) {
        event.preventDefault();
        panel(null);
        return;
      }
      if (overlayBusy || hasBlockingModalDialog()) return;
      event.preventDefault();
      const active = document.activeElement;
      const origin = active instanceof HTMLElement && active !== document.body ? active : undefined;
      hideForPanel();
      if (daily) return showDailyNote();
      panel(help ? "shortcuts" : "quick-open", origin ? { origin } : undefined);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [quickOpenOpen, overlayBusy, hideForPanel, panel]);
}

function useWorkspaceLayout({
  panel,
  quickOpenOpen = false,
  overlayBusy = false,
}: Pick<WorkspaceProps, "panel" | "quickOpenOpen" | "overlayBusy">) {
  const menu = useSidebarMenu();
  const sidebar = useSidebarWidth();
  useWorkspaceShortcuts({
    quickOpenOpen,
    overlayBusy,
    hideForPanel: menu.hideForPanel,
    panel,
  });
  const choose = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    menu.store.hide();
  };
  const openPanel: SidebarPanel = (next, origin, targetPageId) => {
    menu.hideForPanel();
    panel(next, { origin, targetPageId });
  };
  const openQuickOpen = (event: MouseEvent<HTMLButtonElement>) => {
    panel("quick-open", { origin: event.currentTarget });
  };
  const followLink = usePageLinks(choose);
  const reviewRotation = () => panel("rotation");
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.width}px`,
  };
  return { sidebar, menu, choose, openPanel, openQuickOpen, followLink, reviewRotation, style };
}

type WorkspaceSidebarProps = {
  menu: ReturnType<typeof useSidebarMenu>;
  sidebarRef: RefObject<HTMLDivElement | null>;
  choose: (item: Item) => void;
  openPanel: SidebarPanel;
  dark: boolean;
  toggleDark: () => void;
  navigationFocus?: RefObject<HTMLButtonElement | null>;
};

function WorkspaceSidebar({
  menu,
  sidebarRef,
  choose,
  openPanel,
  dark,
  toggleDark,
  navigationFocus,
}: WorkspaceSidebarProps) {
  const { compact, menuOpen, store, closeButton, autoFocusOnHide } = menu;
  const sidebarDialogProps = compact
    ? ({ role: "dialog", "aria-label": "サイドバー", "aria-modal": "true" } as const)
    : ({ role: "presentation" } as const);
  return (
    <aside
      className={styles.sidebarShell}
      role={compact ? "presentation" : undefined}
      aria-label={compact ? undefined : "サイドバー"}
    >
      <Dialog
        ref={sidebarRef}
        store={store}
        id="workspace-sidebar"
        {...sidebarDialogProps}
        data-testid="sidebar"
        className={styles.sidebar}
        modal={compact}
        portal={false}
        alwaysVisible={!compact}
        unmountOnHide={false}
        focusable={compact}
        autoFocusOnShow={compact}
        autoFocusOnHide={autoFocusOnHide}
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
                render={<IconButton name="close" size="row" label="メニューを閉じる" />}
              />
            )}
          </Sidebar>
        </FocusTrapRegion>
      </Dialog>
    </aside>
  );
}

export default function Workspace(props: WorkspaceProps) {
  const { dark, toggleDark, panel, navigationFocus, overlayBusy = false } = props;
  const workspaceRef = useRef<HTMLDivElement>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const { sidebar, menu, choose, openPanel, openQuickOpen, followLink, reviewRotation, style } =
    useWorkspaceLayout(props);
  const { compact, menuOpen, store } = menu;
  const virtualKeyboardOpen = useVirtualKeyboardOpen(compact);
  useSidebarSwipe({
    enabled: compact,
    menuOpen,
    overlayBusy,
    open: store.show,
    close: store.hide,
    workspaceRef,
    sidebarRef,
  });
  const menuTrigger = compact && (
    <DialogDisclosure
      store={store}
      ref={navigationFocus}
      render={<IconButton name="menu" size="row" label="メニュー" />}
    />
  );
  return (
    <div
      ref={workspaceRef}
      className={styles.workspace}
      data-testid="workspace"
      data-sidebar-modal-open={menuOpen || undefined}
      data-virtual-keyboard={virtualKeyboardOpen ? "true" : undefined}
      style={style}
    >
      <WorkspaceMentionDirectory />
      <WorkspaceSidebar
        menu={menu}
        sidebarRef={sidebarRef}
        choose={choose}
        openPanel={openPanel}
        dark={dark}
        toggleDark={toggleDark}
        navigationFocus={navigationFocus}
      />
      {!compact && <SidebarResize {...sidebar} />}
      <main className={styles.main} onClickCapture={followLink}>
        <WorkspaceDocument
          compact={compact}
          menuTrigger={menuTrigger}
          panel={panel}
          dark={dark}
          reviewRotation={reviewRotation}
          openQuickOpen={openQuickOpen}
          choose={choose}
        />
      </main>
    </div>
  );
}
function selectDocumentItem(state: ReturnType<typeof useVault.getState>) {
  const selected = state.items.find((item) => item.id === state.selected);
  if (!selected) return;
  const { id, title, icon, favorite, locked, template, parentId } = selected;
  return { id, title, icon, favorite, locked, template, parentId };
}
function WorkspaceDocument({
  compact,
  menuTrigger,
  panel,
  dark,
  reviewRotation,
  openQuickOpen,
  choose,
}: Omit<WorkspaceProps, "toggleDark" | "navigationFocus" | "quickOpenOpen" | "overlayBusy"> & {
  compact: boolean;
  menuTrigger: ReactNode;
  reviewRotation: () => void;
  openQuickOpen: (event: MouseEvent<HTMLButtonElement>) => void;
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
            size="row"
            label={shared ? "ワークスペースのメンバーに共有" : "プライベート"}
          />
          <PageBreadcrumbs choose={choose} />
        </div>
        <div className={styles.topbarActions}>
          <IconButton
            name="search"
            size="row"
            label="ページへ移動"
            title={`ページへ移動 (${quickOpenShortcutHint()})`}
            aria-haspopup="dialog"
            aria-keyshortcuts="Control+K Meta+K"
            onClick={openQuickOpen}
          />
          <SyncStatus panel={panel} compact={compact} />
        </div>
      </header>
      <RevocationRotationNotice onReview={reviewRotation} />
      <Document item={selected} missing={selectedId !== null} dark={dark} panel={panel} />
    </>
  );
}
