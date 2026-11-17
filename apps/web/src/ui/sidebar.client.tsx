import { memo, useEffect, useMemo, useState, type CSSProperties } from "react";
import { useShallow } from "zustand/react/shallow";
import { Selector } from "@astryxdesign/core/Selector";
import { InternationalizationProvider } from "@astryxdesign/core/i18n";
import jaJP from "@astryxdesign/core/locales/ja-JP.generated.js";
import type { Item } from "@veylo/core";
import { version as appVersion } from "../../../../package.json";
import { useVault, add, movePage, switchWorkspace, lockVault } from "../application/vault.client";
import { Brand, IconButton, SecurityIcon } from "./components.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import type { Panel } from "./panel";

function Sidebar({
  pages,
  tags,
  choose,
  panel,
}: {
  pages: Item[];
  tags: string[];
  choose: (item: Item) => void;
  panel: (panel: Panel) => void;
}) {
  const state = useVault(
    useShallow((state) => ({ workspaces: state.workspaces, workspaceId: state.workspaceId })),
  );
  const currentWorkspace = state.workspaces.find((w) => w.id === state.workspaceId);
  const shared = Boolean(currentWorkspace?.access);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState(false);
  const [tag, setTag] = useState("");
  return (
    <>
      <div className="sidebar-header">
        <div className="sidebar-brand">
          <Brand />
          <span className="personal-label">{shared ? "SHARED" : "PERSONAL"}</span>
        </div>
        <div className="profile">
          <span className="avatar">{currentWorkspace?.name.slice(0, 1)}</span>
          <InternationalizationProvider locale="ja-JP" messages={{ "ja-JP": jaJP }}>
            <Selector
              label="ワークスペースを切り替え"
              isLabelHidden
              containerClassName="workspace-select"
              size="md"
              variant="ghost"
              options={state.workspaces.map((w) => ({ value: w.id, label: w.name }))}
              value={state.workspaceId ?? ""}
              hasSearch
              searchPlaceholder="ワークスペースを検索"
              onChange={(value) => run(() => switchWorkspace(value))}
            />
          </InternationalizationProvider>
          <IconButton
            name="settings"
            label="ワークスペースの設定"
            onClick={() => panel("workspaces")}
          />
        </div>
        <label className="sidebar-search">
          <Icon name="search" size={17} />
          <input
            aria-label="ページを検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="検索する…"
          />
          <kbd>⌕</kbd>
        </label>
      </div>
      <div className="sidebar-scroll">
        <nav className="vault-nav" aria-label="保管庫">
          <button
            className={!favorites ? "selected" : ""}
            onClick={() => {
              setFavorites(false);
              setTag("");
              setQuery("");
            }}
          >
            <Icon name="note" />
            <span>すべてのメモ</span>
            <small>{pages.length}</small>
          </button>
          <button className={favorites ? "selected" : ""} onClick={() => setFavorites(!favorites)}>
            <Icon name="star" />
            <span>お気に入り</span>
          </button>
        </nav>
        <div className="sidebar-section-title">
          {favorites ? (
            <span>お気に入り</span>
          ) : (
            <SecurityIcon
              name="lock"
              label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
            />
          )}
          <div className="sidebar-section-actions">
            <IconButton
              name="download"
              label="Notionからインポート"
              onClick={() => panel("import")}
            />
            <IconButton name="plus" label="ページを追加" onClick={() => run(() => add())} />
          </div>
        </div>
        <PageTree pages={pages} query={query} favorites={favorites} tag={tag} choose={choose} />
        <button className="new-page" onClick={() => run(() => add())}>
          <Icon name="plus" size={16} />
          新しいページ
        </button>
      </div>
      <SidebarTags tags={tags} tag={tag} setTag={setTag} />
      <div className="sidebar-bottom">
        <button onClick={() => panel("settings")}>
          <Icon name="settings" />
          設定とセキュリティ
        </button>
        <button onClick={() => run(lockVault)}>
          <Icon name="lock" />
          保管庫をロック
        </button>
        <div className="sidebar-foot">
          <CloudStatus />
          <small>Veylo {appVersion}</small>
        </div>
      </div>
    </>
  );
}
export default memo(Sidebar);

function SidebarTags({
  tags,
  tag,
  setTag,
}: {
  tags: string[];
  tag: string;
  setTag: (tag: string) => void;
}) {
  if (!tags.length) return null;
  return (
    <>
      <div className="sidebar-section-title">
        <span>タグ</span>
        {tag && (
          <button className="text-button" onClick={() => setTag("")}>
            解除
          </button>
        )}
      </div>
      <div className="sidebar-tags">
        {tags.map((t) => (
          <button
            key={t}
            className={tag === t ? "selected" : ""}
            onClick={() => setTag(tag === t ? "" : t)}
          >
            <span>#</span>
            {t}
          </button>
        ))}
      </div>
    </>
  );
}

function isAttachmentType(type: unknown) {
  return type === "file" || type === "image" || type === "video" || type === "audio";
}
function attachmentText(node: Record<string, unknown>): string[] {
  const text: string[] = [];
  if (isAttachmentType(node.type) && node.props && typeof node.props === "object") {
    const props = node.props as Record<string, unknown>;
    if (typeof props.url === "string" && props.url) {
      if ((node.type === "file" || props.showPreview === false) && typeof props.name === "string")
        text.push(props.name);
      if (typeof props.caption === "string") text.push(props.caption);
    }
  }
  return text;
}

function searchableText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(searchableText).join("");
  if (!value || typeof value !== "object") return "";
  const node = value as Record<string, unknown>;
  if (typeof node.text === "string") return node.text;
  if (Array.isArray(node.rows)) return node.rows.map(searchableText).join("\n");
  if (Array.isArray(node.cells)) return node.cells.map(searchableText).join("\t");
  const text = [searchableText(node.content)];
  text.push(...attachmentText(node));
  if (Array.isArray(node.children)) text.push(...node.children.map(searchableText));
  return text.join("\n");
}

function PageTree({
  pages,
  query,
  favorites,
  tag,
  choose,
}: {
  pages: Item[];
  query: string;
  favorites: boolean;
  tag: string;
  choose: (item: Item) => void;
}) {
  const selectedId = useVault((state) => state.selected);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; placement: "before" | "after" } | null>(null);
  const { pageById, parents } = useMemo(
    () => ({
      pageById: new Map(pages.map((page) => [page.id, page])),
      parents: new Set(pages.map((page) => page.parentId)),
    }),
    [pages],
  );
  const filtering = Boolean(query || tag || favorites);
  const filtered = useMemo(() => {
    const hiddenByParent = (item: Item) => {
      const seen = new Set([item.id]);
      let parent = item.parentId;
      while (parent && !seen.has(parent)) {
        if (collapsed.has(parent)) return true;
        seen.add(parent);
        parent = pageById.get(parent)?.parentId ?? null;
      }
      return false;
    };
    const search = query.toLowerCase();
    return pages.filter(
      (i) =>
        (filtering || !hiddenByParent(i)) &&
        (!favorites || i.favorite) &&
        (!tag || i.tags.includes(tag)) &&
        (!search ||
          `${i.title} ${i.tags.join(" ")} ${i.blocks.map(searchableText).join("\n")}`
            .toLowerCase()
            .includes(search)),
    );
  }, [pages, pageById, collapsed, filtering, favorites, tag, query]);
  useEffect(
    () =>
      useVault.subscribe((state, previous) => {
        if (state.selected === previous.selected) return;
        setCollapsed((current) => {
          const next = new Set(current);
          const seen = new Set<string>();
          let parent = state.items.find((page) => page.id === state.selected)?.parentId;
          while (parent && !seen.has(parent)) {
            seen.add(parent);
            next.delete(parent);
            parent = state.items.find((page) => page.id === parent)?.parentId;
          }
          return next.size === current.size ? current : next;
        });
      }),
    [],
  );
  const depth = (item: Item) => {
    let d = 0;
    let parent = item.parentId;
    const seen = new Set([item.id]);
    while (parent && d < 8 && !seen.has(parent)) {
      seen.add(parent);
      const p = pageById.get(parent);
      if (!p) break;
      d++;
      parent = p.parentId;
    }
    return d;
  };
  return (
    <nav className="page-tree" aria-label="ページ一覧">
      {filtered.map((item) => {
        const title = item.title || "無題";
        return (
          <div
            className="page-tree-entry"
            key={item.id}
            style={{ "--page-depth": depth(item) } as CSSProperties}
          >
            <button
              className={`page-link ${selectedId === item.id ? "selected" : ""}`}
              aria-current={selectedId === item.id ? "page" : undefined}
              draggable
              title={`${title} — ドラッグ、またはAlt＋↑↓で並べ替え`}
              data-dragging={dragged === item.id || undefined}
              data-drop={drop?.id === item.id ? drop.placement : undefined}
              onDragStart={(event) => {
                window.dispatchEvent(new Event("veylo:flush"));
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-veylo-page", item.id);
                setDragged(item.id);
              }}
              onDragOver={(event) => {
                if (
                  !dragged ||
                  dragged === item.id ||
                  pageById.get(dragged)?.parentId !== item.parentId
                )
                  return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                const rect = event.currentTarget.getBoundingClientRect();
                const placement = event.clientY < rect.y + rect.height / 2 ? "before" : "after";
                setDrop((current) =>
                  current?.id === item.id && current.placement === placement
                    ? current
                    : { id: item.id, placement },
                );
              }}
              onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                  setDrop((current) => (current?.id === item.id ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const id = event.dataTransfer.getData("application/x-veylo-page");
                if (id === dragged && drop?.id === item.id)
                  run(() => movePage(id, item.id, drop.placement));
                setDragged(null);
                setDrop(null);
              }}
              onDragEnd={() => {
                setDragged(null);
                setDrop(null);
              }}
              onKeyDown={(event) => {
                if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                const siblings = pages.filter((page) => page.parentId === item.parentId);
                const direction = event.key === "ArrowUp" ? -1 : 1;
                const target =
                  siblings[siblings.findIndex((page) => page.id === item.id) + direction];
                if (target)
                  run(() => movePage(item.id, target.id, direction < 0 ? "before" : "after"));
              }}
              onClick={() => choose(item)}
            >
              <span className="page-icon">{item.icon}</span>
              <span>{title}</span>
              {item.favorite && <Icon name="star" size={12} />}
            </button>
            {!filtering && parents.has(item.id) && (
              <PageToggle item={item} collapsed={collapsed} setCollapsed={setCollapsed} />
            )}
          </div>
        );
      })}
      {!filtered.length && (
        <p className="sidebar-empty">{query ? "見つかりませんでした" : "まだページがありません"}</p>
      )}
    </nav>
  );
}

function PageToggle({
  item,
  collapsed,
  setCollapsed,
}: {
  item: Item;
  collapsed: Set<string>;
  setCollapsed: (update: (current: Set<string>) => Set<string>) => void;
}) {
  return (
    <button
      className={`page-toggle ${collapsed.has(item.id) ? "" : "expanded"}`}
      aria-label={`${item.title || "無題"}の子ページを${collapsed.has(item.id) ? "展開" : "折りたたむ"}`}
      aria-expanded={!collapsed.has(item.id)}
      onClick={() =>
        setCollapsed((current) => {
          const next = new Set(current);
          if (next.has(item.id)) next.delete(item.id);
          else next.add(item.id);
          return next;
        })
      }
    >
      <Icon name="chevron" size={12} />
    </button>
  );
}

function CloudStatus() {
  const cloud = useVault((state) => state.cloud);
  return (
    <span>
      <i />
      {cloud ? "クラウド接続中" : "この端末に保存"}
    </span>
  );
}
