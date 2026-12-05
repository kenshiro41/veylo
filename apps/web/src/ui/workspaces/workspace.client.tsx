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
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { useVault } from "@/application/vault.client";
import Document from "@/ui/editor/document.client";
import { useMediaQuery } from "@/ui/hooks/use-media-query";
import { usePageLinks } from "@/ui/hooks/use-page-links";
import Sidebar from "@/ui/pages/sidebar.client";
import { type OpenPanel, type SidebarPanel } from "@/ui/panel";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { RevocationRotationNotice } from "@/ui/settings/rotation-settings.client";
import { PageBreadcrumbs } from "@/ui/workspaces/page-breadcrumbs.client";
import {
  SidebarResize,
  SidebarWidthControl,
  useSidebarWidth,
} from "@/ui/workspaces/sidebar-resize.client";
import { SyncStatus } from "@/ui/workspaces/sync-status.client";
import { type Item } from "@veylo/core";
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

function useWorkspaceLayout(panel: WorkspaceProps["panel"]) {
  const menu = useSidebarMenu();
  const sidebar = useSidebarWidth();
  const choose = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    menu.store.hide();
  };
  const openPanel: SidebarPanel = (next, origin) => {
    menu.hideForPanel();
    panel(next, { origin });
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
  const { compact, menuOpen, store, closeButton, autoFocusOnHide } = menu;
  const sidebarDialogProps = compact
    ? ({ role: "dialog", "aria-label": "サイドバー", "aria-modal": "true" } as const)
    : ({ role: "presentation" } as const);
  const menuTrigger = compact && (
    <DialogDisclosure
      store={store}
      ref={navigationFocus}
      render={<IconButton name="menu" size="row" label="メニュー" />}
    />
  );
  return (
    <div
      className={styles.workspace}
      data-testid="workspace"
      data-sidebar-modal-open={menuOpen || undefined}
      style={style}
    >
      <aside
        className={styles.sidebarShell}
        role={compact ? "presentation" : undefined}
        aria-label={compact ? undefined : "サイドバー"}
      >
        <Dialog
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
              resizeControl={<SidebarWidthControl {...sidebar} compact={compact} />}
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
            size="row"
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
