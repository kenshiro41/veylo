import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
} from "react";
import { parsePageQuery, pageFilterPredicate } from "@/application/pages/page-query";
import {
  useVault,
  vaultPageUpdatedAt,
  matchesVaultPageSearch,
  pruneVaultPageSearch,
} from "@/application/vault.client";
import { sameTreeItems, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { usePageDrag } from "@/ui/pages/page-tree-drag";
import { moveSibling, PageOrderMenu, PageTreeRowMenu } from "@/ui/pages/page-tree-menu.client";
import {
  type PageTreeNode,
  buildPageTree,
  filterVisibleNodes,
  siblingTargets,
} from "@/ui/pages/page-tree-model";
import { usePageTreeWindow } from "@/ui/pages/page-tree-window";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { type Item } from "@veylo/core";
import styles from "@/ui/pages/page-tree.module.css";

type PageTreeProps = {
  readOnly?: boolean;
  shared: boolean;
  query: string;
  favorites: boolean;
  tags: string[];
  choose: (item: Item) => void;
  onAddPage: () => void;
  onDeletePage: (item: Item, origin: HTMLButtonElement) => void;
};
type ButtonEvents = ComponentProps<"button">;
type DepthStyle = CSSProperties & { "--page-depth": number };
type GuideLevelStyle = CSSProperties & { "--guide-level": number };

const MAX_TREE_DEPTH = 8;
const GUIDE_LEVEL_STYLES: readonly GuideLevelStyle[] = Array.from(
  { length: MAX_TREE_DEPTH },
  (_, level) => ({ "--guide-level": level }),
);

function ancestors(item: Item | undefined, pageById: Map<string, Item>) {
  const ids = new Set<string>();
  let parent = item?.parentId;
  while (parent && parent !== item?.id && !ids.has(parent)) {
    const page = pageById.get(parent);
    if (!page) break;
    ids.add(parent);
    parent = page.parentId;
  }
  return ids;
}

const move: ButtonEvents["onKeyDown"] = (event) => {
  if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  moveSibling(event.currentTarget.value, event.key === "ArrowUp" ? -1 : 1);
};

function useCollapsedReveal(setCollapsed: Dispatch<SetStateAction<Set<string>>>) {
  useEffect(() => {
    let lastSelected = useVault.getState().selected;
    return useVault.subscribe((state) => {
      if (state.selected === lastSelected) return;
      lastSelected = state.selected;
      const nextSelected = state.selected;
      if (!nextSelected) return;
      setCollapsed((current) => {
        if (!current.size) return current;
        const items = new Map(state.items.map((page) => [page.id, page]));
        const reveal = ancestors(items.get(nextSelected), items);
        const next = new Set([...current].filter((id) => !reveal.has(id)));
        return current.size === next.size ? current : next;
      });
    });
  }, [setCollapsed]);
}

type PageTreeRowContext = {
  collapsed: ReadonlySet<string>;
  uncachedPages: ReadonlySet<string>;
  filtering: boolean;
  selected: string | null;
  drag: ReturnType<typeof usePageDrag>;
};
function toPageTreeRow(node: PageTreeNode, context: PageTreeRowContext) {
  const { item, depth, hasChildren } = node;
  const { collapsed, uncachedPages, filtering, selected, drag } = context;
  const displayDepth = filtering ? 0 : Math.min(MAX_TREE_DEPTH, depth);
  const style: DepthStyle = { "--page-depth": displayDepth };
  const guideLines: number[] = [];
  const connectorLevel = displayDepth < 1 ? null : displayDepth - 1;
  for (let level = 0; level < (connectorLevel ?? 0); level++) {
    if (node.ancestorLines[level]) guideLines.push(level);
  }
  if (connectorLevel !== null && !node.isLastSibling) guideLines.push(connectorLevel);
  return {
    item,
    style,
    title: item.title || "無題",
    expanded: !collapsed.has(item.id),
    hasChildren: !filtering && hasChildren,
    current: selected === item.id,
    uncached: uncachedPages.has(item.id),
    dragging: drag.dragged === item.id || undefined,
    placement: drag.drop?.id === item.id ? drag.drop.placement : undefined,
    connectorLevel,
    guideLines,
    isLastSibling: node.isLastSibling,
  };
}

function usePageTree({ query, favorites, tags, choose }: PageTreeProps) {
  const selected = useVault((state) => state.selected);
  const uncachedPages = useVault((state) => state.uncachedPages);
  const treeItems = useVaultSelector(
    (state) => state.items,
    (previous, next) => sameTreeItems(previous, next, Boolean(query), tags.length > 0),
  );
  const tree = buildPageTree(treeItems);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const drag = usePageDrag(tree.pageById);
  const listRef = useRef<HTMLDivElement>(null);
  const filtering = Boolean(query || tags.length || favorites);
  const search = query.toLowerCase();

  useEffect(() => {
    pruneVaultPageSearch(tree.pageById);
  }, [tree]);
  useCollapsedReveal(setCollapsed);

  const navigate: ButtonEvents["onClick"] = (event) => {
    const item = tree.pageById.get(event.currentTarget.value);
    if (item) choose(item);
  };
  const parsed = parsePageQuery(search);
  const include = pageFilterPredicate(parsed.filters, uncachedPages, vaultPageUpdatedAt);
  const visible = filterVisibleNodes(tree, {
    search,
    favorites,
    tags,
    collapsed,
    matchesSearch: (item) => include(item) && matchesVaultPageSearch(item, parsed.search),
  });
  const selectedIndex = selected ? visible.findIndex((node) => node.item.id === selected) : -1;
  const currentItem = selectedIndex >= 0 ? visible[selectedIndex].item : undefined;
  const siblings = currentItem ? siblingTargets(tree, currentItem.id) : {};
  const filterKey = JSON.stringify([favorites, tags, search]);
  const windowRange = usePageTreeWindow(listRef, {
    totalCount: visible.length,
    selectedIndex,
    filterKey,
  });
  const rows = visible
    .slice(windowRange.start, windowRange.end)
    .map((node) => toPageTreeRow(node, { collapsed, uncachedPages, filtering, selected, drag }));
  const hasHierarchy = !filtering && visible.some((node) => node.hasChildren || node.depth > 0);
  const toggle: ButtonEvents["onClick"] = (event) => {
    const id = event.currentTarget.value;
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  return {
    rows,
    totalCount: visible.length,
    hasHierarchy,
    currentItem,
    hasPrev: Boolean(siblings.prev),
    hasNext: Boolean(siblings.next),
    listRef,
    windowStyle: windowRange.style,
    drag,
    navigate,
    toggle,
    filtering,
  };
}

type PageSectionHeadingProps = {
  favorites: boolean;
  shared: boolean;
  readOnly: boolean;
  currentId?: string;
  hasPrev: boolean;
  hasNext: boolean;
  onAddPage: () => void;
};
function PageSectionHeading(props: PageSectionHeadingProps) {
  const { favorites, shared, readOnly, currentId, hasPrev, hasNext, onAddPage } = props;
  const canReorder = !readOnly && currentId && (hasPrev || hasNext);
  return (
    <div className={styles.sectionHeader} data-testid="sidebar-section-title">
      <div className={styles.sectionTitleGroup}>
        <span className={styles.sectionLabel}>{favorites ? "お気に入り" : "ページ"}</span>
        {!favorites && (
          <IconTooltip
            name="lock"
            size="sm"
            label={shared ? "ワークスペースのメンバーに共有" : "プライベート"}
          />
        )}
        {readOnly && <span className={styles.readOnlyTag}>閲覧のみ</span>}
      </div>
      {!readOnly && (
        <div className={styles.sectionActions}>
          {canReorder && <PageOrderMenu id={currentId} hasPrev={hasPrev} hasNext={hasNext} />}
          <IconButton name="plus" size="sm" label="ページを追加" onClick={onAddPage} />
        </div>
      )}
    </div>
  );
}

type PageTreeRowLinkProps = {
  row: ReturnType<typeof toPageTreeRow>;
  titleId: string;
  readOnly: boolean;
  drag: ReturnType<typeof usePageDrag>;
  navigate: ButtonEvents["onClick"];
};
function PageTreeRowLink(props: PageTreeRowLinkProps) {
  const { row, titleId, readOnly, drag, navigate } = props;
  const { item, title, current, dragging, placement } = row;
  return (
    <button
      type="button"
      className={`${styles.link} ${current ? styles.linkSelected : ""} ${readOnly ? "" : styles.linkEditable}`}
      data-testid="page-link"
      aria-current={current ? "page" : undefined}
      value={item.id}
      draggable={!readOnly}
      title={readOnly ? title : `${title} — ドラッグ、またはAlt+↑ / Alt+↓で並べ替え`}
      data-dragging={dragging}
      data-drop={placement}
      onDragStart={drag.start}
      onDragOver={drag.over}
      onDragLeave={drag.leave}
      onDrop={drag.finish}
      onDragEnd={drag.clear}
      onKeyDown={readOnly ? undefined : move}
      onClick={navigate}
    >
      <span className={styles.icon}>{item.icon}</span>
      <span id={titleId} className={styles.title} data-testid="page-link-title">
        {title}
      </span>
      {item.locked && (
        <span className={styles.lockedIcon} aria-hidden="true">
          <Icon name="lock" size={14} />
        </span>
      )}
      {item.favorite && (
        <span className={styles.favoriteIcon} aria-hidden="true">
          <Icon name="star" size={14} />
        </span>
      )}
    </button>
  );
}

type PageTreeRowProps = {
  row: ReturnType<typeof toPageTreeRow>;
  readOnly: boolean;
  drag: ReturnType<typeof usePageDrag>;
  navigate: ButtonEvents["onClick"];
  toggle: ButtonEvents["onClick"];
  onDeletePage: (item: Item, origin: HTMLButtonElement) => void;
};
function PageTreeRow(props: PageTreeRowProps) {
  const { row, readOnly, drag, navigate, toggle, onDeletePage } = props;
  const { item, style, title, expanded, hasChildren, current, uncached } = row;
  const { connectorLevel, guideLines, isLastSibling } = row;
  const titleId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <div
      className={`${styles.entry} ${readOnly ? "" : styles.entryEditable}`}
      style={style}
      data-testid="page-row"
      data-menu-open={menuOpen || undefined}
    >
      <PageTreeRowLink
        row={row}
        titleId={titleId}
        readOnly={readOnly}
        drag={drag}
        navigate={navigate}
      />
      {connectorLevel !== null && (
        <span className={styles.guides} aria-hidden="true" data-testid="page-tree-guides">
          {guideLines.map((level) => (
            <span key={level} className={styles.guideLine} style={GUIDE_LEVEL_STYLES[level]} />
          ))}
          <span
            className={`${styles.guideConnector} ${hasChildren ? styles.guideConnectorWithToggle : ""}`}
            style={GUIDE_LEVEL_STYLES[connectorLevel]}
            data-testid="page-tree-connector"
            data-last-sibling={isLastSibling ? "true" : "false"}
          />
        </span>
      )}
      {hasChildren && (
        <button
          type="button"
          value={item.id}
          className={`${styles.toggle} ${expanded ? styles.toggleExpanded : ""}`}
          aria-label={`${title}の子ページを${expanded ? "折りたたむ" : "展開"}`}
          aria-expanded={expanded}
          onClick={toggle}
        >
          <Icon name="chevron" size={14} />
        </button>
      )}
      {!readOnly && (
        <PageTreeRowMenu
          item={item}
          title={title}
          titleId={titleId}
          current={current}
          uncached={uncached}
          open={menuOpen}
          setOpen={setMenuOpen}
          onDelete={onDeletePage}
        />
      )}
    </div>
  );
}

type PageTreeEmptyProps = {
  empty: boolean;
  filtering: boolean;
  readOnly: boolean;
  onAddPage: () => void;
};
function PageTreeEmpty(props: PageTreeEmptyProps) {
  const { empty, filtering, readOnly, onAddPage } = props;
  return (
    <>
      <output className={styles.empty} aria-label="ページ検索結果">
        {empty && filtering ? "見つかりませんでした" : ""}
      </output>
      {empty && !filtering && (
        <div className={styles.emptyBlock}>
          <p className={styles.empty}>まだページがありません</p>
          {!readOnly && (
            <button type="button" className={styles.emptyCreate} onClick={onAddPage}>
              <Icon name="plus" />
              <span>新しいページ</span>
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function PageTree(props: PageTreeProps) {
  const pageTree = usePageTree(props);
  return (
    <nav
      className={`${styles.tree} ${pageTree.hasHierarchy ? "" : styles.treeFlat}`}
      aria-label="ページ一覧"
    >
      <PageSectionHeading
        favorites={props.favorites}
        shared={props.shared}
        readOnly={Boolean(props.readOnly)}
        currentId={pageTree.currentItem?.id}
        hasPrev={pageTree.hasPrev}
        hasNext={pageTree.hasNext}
        onAddPage={props.onAddPage}
      />
      <div className={styles.rows} ref={pageTree.listRef} style={pageTree.windowStyle}>
        {pageTree.rows.map((row) => (
          <PageTreeRow
            key={row.item.id}
            row={row}
            readOnly={Boolean(props.readOnly)}
            drag={pageTree.drag}
            navigate={pageTree.navigate}
            toggle={pageTree.toggle}
            onDeletePage={props.onDeletePage}
          />
        ))}
      </div>
      <PageTreeEmpty
        empty={pageTree.totalCount === 0}
        filtering={pageTree.filtering}
        readOnly={Boolean(props.readOnly)}
        onAddPage={props.onAddPage}
      />
    </nav>
  );
}
