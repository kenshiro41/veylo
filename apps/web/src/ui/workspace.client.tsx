import { useCallback, useMemo, useState, type CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { ResizeHandle, useResizable, percent } from "@astryxdesign/core/Resizable";
import { pixel } from "@astryxdesign/core/Resizable/utils";
import { orderedPages, type Item } from "@veylo/core";
import { useVault, syncNow, lockVault, retryLocalSaves } from "../application/vault.client";
import { IconButton, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import { usePageLinks } from "./use-page-links";
import type { Panel } from "./panel";
import Sidebar from "./sidebar.client";
import Document from "./document.client";

export default function Workspace({
  dark,
  toggleDark,
  panel,
}: {
  dark: boolean;
  toggleDark: () => void;
  panel: (panel: Panel) => void;
}) {
  const items = useVault((state) => state.items);
  const selectedId = useVault((state) => state.selected);
  const shared = useVault((state) =>
    Boolean(state.workspaces.find((w) => w.id === state.workspaceId)?.access),
  );
  const selected = items.find((item) => item.id === selectedId);
  const { pages, tags } = useMemo(
    () => ({
      pages: orderedPages(items),
      tags: Array.from(new Set(items.flatMap((page) => page.tags))).sort(),
    }),
    [items],
  );
  const [mobile, setMobile] = useState(false);
  const sidebar = useResizable({
    defaultSize: 272,
    minSize: 200,
    maxSize: percent(45, { min: pixel(200) }),
    autoSaveId: "veylo-sidebar",
  });
  const choose = useCallback((item: Item) => {
    window.dispatchEvent(new Event("veylo:flush"));
    useVault.setState({ selected: item.id });
    setMobile(false);
  }, []);
  const openPanel = useCallback(
    (next: Panel) => {
      setMobile(false);
      panel(next);
    },
    [panel],
  );
  const followLink = usePageLinks(choose);
  return (
    <div className="workspace" style={{ "--sidebar-width": `${sidebar.size}px` } as CSSProperties}>
      <aside className={`sidebar ${mobile ? "shown" : ""}`}>
        <Sidebar pages={pages} tags={tags} choose={choose} panel={openPanel} />
        <ResizeHandle
          position="overlay"
          resizable={sidebar}
          className="sidebar-resize"
          label="サイドバーの幅を変更"
          isAlwaysVisible={false}
        />
      </aside>
      {mobile && (
        <button
          className="sidebar-backdrop"
          aria-label="メニューを閉じる"
          onClick={() => setMobile(false)}
        />
      )}
      <main className="main" onClickCapture={followLink}>
        <header className="topbar">
          <div className="breadcrumbs">
            <span className="mobile-menu">
              <IconButton name="menu" label="メニュー" onClick={() => setMobile(!mobile)} />
            </span>
            <SecurityIcon
              name="lock"
              label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
            />
            <Icon name="chevron" size={13} />
            <span className="breadcrumb-current">{selected?.title || "ワークスペース"}</span>
          </div>
          <div className="topbar-actions">
            <SyncStatus panel={panel} />
            <span className="topbar-divider" />
            <IconButton name={dark ? "sun" : "moon"} label="テーマ切り替え" onClick={toggleDark} />
            <IconButton name="lock" label="ロック" onClick={() => run(lockVault)} />
          </div>
        </header>
        <Document
          item={selected}
          missing={selectedId !== null}
          pages={pages}
          tags={tags}
          shared={shared}
          dark={dark}
          panel={panel}
        />
      </main>
    </div>
  );
}

function SyncStatus({ panel }: { panel: (panel: Panel) => void }) {
  const state = useVault(
    useShallow((state) => ({
      pending: state.pending,
      unsaved: state.unsaved,
      saveFailed: state.saveFailed,
      conflicts: state.conflicts,
      syncStatus: state.syncStatus,
    })),
  );
  return (
    <>
      <button
        className="sync-button"
        onClick={() => run(state.unsaved ? retryLocalSaves : syncNow)}
      >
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
        <button className="conflict-chip" onClick={() => panel("conflicts")}>
          {state.conflicts}件の競合
        </button>
      )}
    </>
  );
}
