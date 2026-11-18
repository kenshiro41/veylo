import { type ComponentProps, useState, type CSSProperties } from "react";
import { type Panel } from "./panel";
import { type Item, orderedPages } from "@veylo/core";
import { useShallow } from "zustand/react/shallow";
import { ResizeHandle, useResizable, percent } from "@astryxdesign/core/Resizable";
import { pixel } from "@astryxdesign/core/Resizable/utils";
import { useVault, syncNow, lockVault, retryLocalSaves } from "../application/vault.client";
import { IconButton, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import { usePageLinks } from "./use-page-links";
import Sidebar from "./sidebar.client";
import Document from "./document.client";

const lockWorkspace = () => run(lockVault);

type WorkspaceProps = {
  dark: boolean;
  toggleDark: () => void;
  panel: (panel: Panel) => void;
};

function useWorkspaceLayout(panel: WorkspaceProps["panel"]) {
  const items = useVault((state) => state.items);
  const pages = orderedPages(items);
  const tags = Array.from(new Set(items.flatMap((page) => page.tags))).toSorted();
  const [mobile, setMobile] = useState(false);
  const sidebar = useResizable({
    defaultSize: 272,
    minSize: 200,
    maxSize: percent(45, { min: pixel(200) }),
    autoSaveId: "veylo-sidebar",
  });
  const choose: NonNullable<ComponentProps<typeof Sidebar>["choose"]> = (item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    setMobile(false);
  };
  const openPanel: NonNullable<ComponentProps<typeof Sidebar>["panel"]> = (next: Panel) => {
    setMobile(false);
    panel(next);
  };
  const followLink = usePageLinks(choose);
  const style: CSSProperties & { "--sidebar-width": string } = {
    "--sidebar-width": `${sidebar.size}px`,
  };
  const closeMenu = () => setMobile(false);
  const toggleMenu = () => setMobile((shown) => !shown);
  return {
    sidebar,
    mobile,
    pages,
    tags,
    choose,
    openPanel,
    closeMenu,
    followLink,
    toggleMenu,
    style,
  };
}
export default function Workspace({ dark, toggleDark, panel }: WorkspaceProps) {
  const {
    sidebar,
    mobile,
    pages,
    tags,
    choose,
    openPanel,
    closeMenu,
    followLink,
    toggleMenu,
    style,
  } = useWorkspaceLayout(panel);
  return (
    <div className="workspace" style={style}>
      <aside className={`sidebar ${mobile ? "shown" : ""}`}>
        <Sidebar pages={pages} tags={tags} choose={choose} panel={openPanel} />
      </aside>
      <ResizeHandle
        position="overlay"
        pillPlacement="end"
        resizable={sidebar}
        className="sidebar-resize"
        label="サイドバーの幅を変更"
        isAlwaysVisible={false}
      />
      {mobile && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="メニューを閉じる"
          onClick={closeMenu}
        />
      )}
      <main className="main" onClickCapture={followLink}>
        <WorkspaceDocument
          toggleMenu={toggleMenu}
          panel={panel}
          dark={dark}
          toggleDark={toggleDark}
          pages={pages}
          tags={tags}
        />
      </main>
    </div>
  );
}
function WorkspaceDocument({
  toggleMenu,
  panel,
  dark,
  toggleDark,
  pages,
  tags,
}: WorkspaceProps & { toggleMenu: () => void; pages: Item[]; tags: string[] }) {
  const selectedId = useVault((state) => state.selected);
  const selected = useVault((state) => state.items.find((item) => item.id === state.selected));
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((workspace) => workspace.id === state.workspaceId)?.access),
  );
  return (
    <>
      <WorkspaceTopbar
        toggleMenu={toggleMenu}
        shared={shared}
        title={selected?.title}
        panel={panel}
        dark={dark}
        toggleDark={toggleDark}
      />
      <Document
        item={selected}
        missing={selectedId !== null}
        pages={pages}
        tags={tags}
        shared={shared}
        dark={dark}
        panel={panel}
      />
    </>
  );
}

function useSyncStatusModel({ panel }: { panel: (panel: Panel) => void }) {
  const state = useVault(
    useShallow((candidateState) => ({
      pending: candidateState.pending,
      unsaved: candidateState.unsaved,
      saveFailed: candidateState.saveFailed,
      conflicts: candidateState.conflicts,
      syncStatus: candidateState.syncStatus,
    })),
  );
  const syncOrRetry = () => run(state.unsaved ? retryLocalSaves : syncNow);
  const openConflicts = () => panel("conflicts");
  return { syncOrRetry, state, openConflicts };
}
function SyncStatus({ panel }: { panel: (panel: Panel) => void }) {
  const { syncOrRetry, state, openConflicts } = useSyncStatusModel({ panel });
  return (
    <>
      <button type="button" className="sync-button" onClick={syncOrRetry}>
        <Icon name={state.pending || state.unsaved ? "sync" : "check"} size={14} />
        <span>
          {state.unsaved
            ? state.saveFailed
              ? "この端末への保存に失敗"
              : "この端末に保存しています…"
            : !navigator.onLine
              ? "オフライン"
              : state.pending
                ? `${state.pending}件の未同期`
                : state.syncStatus}
        </span>
      </button>
      {state.conflicts > 0 && (
        <button type="button" className="conflict-chip" onClick={openConflicts}>
          {state.conflicts}件の競合
        </button>
      )}
    </>
  );
}
function WorkspaceTopbar({
  toggleMenu,
  shared,
  title,
  panel,
  dark,
  toggleDark,
}: WorkspaceProps & { toggleMenu: () => void; shared: boolean; title?: string }) {
  return (
    <header className="topbar">
      <div className="breadcrumbs">
        <span className="mobile-menu">
          <IconButton name="menu" label="メニュー" onClick={toggleMenu} />
        </span>
        <SecurityIcon
          name="lock"
          label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
        />
        <Icon name="chevron" size={13} />
        <span className="breadcrumb-current">{title || "ワークスペース"}</span>
      </div>
      <div className="topbar-actions">
        <SyncStatus panel={panel} />
        <span className="topbar-divider" />
        <IconButton name={dark ? "sun" : "moon"} label="テーマ切り替え" onClick={toggleDark} />
        <IconButton name="lock" label="ロック" onClick={lockWorkspace} />
      </div>
    </header>
  );
}
