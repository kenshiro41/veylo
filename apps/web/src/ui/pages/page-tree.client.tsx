import { Popover, PopoverDisclosure, PopoverProvider } from "@ariakit/react";
import {
  type Dispatch,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
} from "react";
import {
  useVault,
  movePage,
  matchesVaultPageSearch,
  pruneVaultPageSearch,
} from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { sameTreeItems, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { usePageDrag } from "@/ui/pages/page-tree-drag";
import {
  type PageTreeNode,
  buildPageTree,
  filterVisibleNodes,
  siblingTargets,
} from "@/ui/pages/page-tree-model";
import { usePageTreeWindow } from "@/ui/pages/page-tree-window";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { IconButton } from "@/ui/primitives/icon-button.client";
import { IconTooltip } from "@/ui/primitives/tooltip.client";
import { orderedPages, type Item } from "@veylo/core";
import styles from "@/ui/pages/page-tree.module.css";

type PageTreeProps = {
  readOnly?: boolean;
  shared: boolean;
  query: string;
  favorites: boolean;
  tag: string;
  choose: (item: Item) => void;
  onAddPage: () => void;
};
type ButtonEvents = ComponentProps<"button">;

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

function siblingTarget(pages: readonly Item[], id: string, direction: number) {
  const item = pages.find((page) => page.id === id);
  if (!item) return;
  const siblings = pages.filter((page) => page.parentId === item.parentId);
  const index = siblings.findIndex((page) => page.id === id) + direction;
  return siblings[index];
}

function moveSibling(id: string, direction: number) {
  const target = siblingTarget(orderedPages(useVault.getState().items), id, direction);
  if (target) {
    run(() => movePage(id, target.id, direction < 0 ? "before" : "after"));
  }
}

function usePageOrderControls(id: string) {
  const up = () => moveSibling(id, -1);
  const down = () => moveSibling(id, 1);
  return { up, down };
}

function PageOrderMenu({
  id,
  hasPrev,
  hasNext,
}: {
  id: string;
  hasPrev: boolean;
  hasNext: boolean;
}) {
  const { up, down } = usePageOrderControls(id);
  return (
    <PopoverProvider placement="bottom-end">
      <PopoverDisclosure
        render={<IconButton name="order" size="sm" label="選択ページの並べ替え" />}
      />
      <Popover
        aria-label="選択ページの並べ替え"
        className={styles.orderPopup}
        portal={false}
        fixed
        gutter={4}
        unmountOnHide
      >
        <div className={styles.orderActions}>
          <Button size="sm" label="上へ移動" aria-disabled={!hasPrev} onClick={up} />
          <Button size="sm" label="下へ移動" aria-disabled={!hasNext} onClick={down} />
        </div>
      </Popover>
    </PopoverProvider>
  );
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

function toPageTreeRow(
  node: PageTreeNode,
  context: {
    collapsed: ReadonlySet<string>;
    filtering: boolean;
    selected: string | null;
    drag: ReturnType<typeof usePageDrag>;
  },
) {
  const { item, depth, hasChildren } = node;
  const { collapsed, filtering, selected, drag } = context;
  const style: CSSProperties & { "--page-depth": number } = {
    "--page-depth": Math.min(8, depth),
  };
  return {
    item,
    style,
    title: item.title || "無題",
    expanded: !collapsed.has(item.id),
    hasChildren: !filtering && hasChildren,
    current: selected === item.id,
    dragging: drag.dragged === item.id || undefined,
    placement: drag.drop?.id === item.id ? drag.drop.placement : undefined,
  };
}

function usePageTree({ query, favorites, tag, choose }: PageTreeProps) {
  const selected = useVault((state) => state.selected);
  const treeItems = useVaultSelector(
    (state) => state.items,
    (previous, next) => sameTreeItems(previous, next, Boolean(query), Boolean(tag)),
  );
  const tree = buildPageTree(treeItems);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const drag = usePageDrag(tree.pageById);
  const listRef = useRef<HTMLDivElement>(null);
  const filtering = Boolean(query || tag || favorites);
  const search = query.toLowerCase();

  useEffect(() => {
    pruneVaultPageSearch(tree.pageById);
  }, [tree]);
  useCollapsedReveal(setCollapsed);

  const navigate: ButtonEvents["onClick"] = (event) => {
    const item = tree.pageById.get(event.currentTarget.value);
    if (item) choose(item);
  };
  const visible = filterVisibleNodes(tree, {
    search,
    favorites,
    tag,
    collapsed,
    matchesSearch: matchesVaultPageSearch,
  });
  const selectedIndex = selected ? visible.findIndex((node) => node.item.id === selected) : -1;
  const currentItem = selectedIndex >= 0 ? visible[selectedIndex].item : undefined;
  const siblings = currentItem ? siblingTargets(tree, currentItem.id) : {};
  const filterKey = `${favorites ? 1 : 0}:${tag}:${search}`;
  const windowRange = usePageTreeWindow(listRef, {
    totalCount: visible.length,
    selectedIndex,
    filterKey,
  });
  const rows = visible
    .slice(windowRange.start, windowRange.end)
    .map((node) => toPageTreeRow(node, { collapsed, filtering, selected, drag }));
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

function PageSectionHeading({
  favorites,
  shared,
  readOnly,
  currentId,
  hasPrev,
  hasNext,
  onAddPage,
}: {
  favorites: boolean;
  shared: boolean;
  readOnly: boolean;
  currentId?: string;
  hasPrev: boolean;
  hasNext: boolean;
  onAddPage: () => void;
}) {
  const canReorder = !readOnly && currentId && (hasPrev || hasNext);
  return (
    <div className={styles.sectionHeader} data-testid="sidebar-section-title">
      <div className={styles.sectionTitleGroup}>
        <span className={styles.sectionLabel}>{favorites ? "お気に入り" : "ページ"}</span>
        {!favorites && (
          <IconTooltip
            name="lock"
            size="sm"
            label={shared ? "ワークスペースの参加者に共有" : "プライベート"}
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

function PageTreeRow({
  row,
  readOnly,
  drag,
  navigate,
  toggle,
}: {
  row: ReturnType<typeof toPageTreeRow>;
  readOnly: boolean;
  drag: ReturnType<typeof usePageDrag>;
  navigate: ButtonEvents["onClick"];
  toggle: ButtonEvents["onClick"];
}) {
  const { item, style, title, expanded, hasChildren, current, dragging, placement } = row;
  return (
    <div className={styles.entry} style={style}>
      <button
        type="button"
        className={`${styles.link} ${current ? styles.linkSelected : ""}`}
        data-testid="page-link"
        aria-current={current ? "page" : undefined}
        value={item.id}
        draggable={!readOnly}
        title={readOnly ? title : `${title} — ドラッグ、またはAlt＋↑↓で並べ替え`}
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
        <span className={styles.title} data-testid="page-link-title">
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
    </div>
  );
}

function PageTreeEmpty({
  empty,
  filtering,
  readOnly,
  onAddPage,
}: {
  empty: boolean;
  filtering: boolean;
  readOnly: boolean;
  onAddPage: () => void;
}) {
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
  const {
    rows,
    totalCount,
    hasHierarchy,
    currentItem,
    hasPrev,
    hasNext,
    listRef,
    windowStyle,
    drag,
    navigate,
    toggle,
    filtering,
  } = usePageTree(props);
  return (
    <nav
      className={`${styles.tree} ${hasHierarchy ? "" : styles.treeFlat}`}
      aria-label="ページ一覧"
    >
      <PageSectionHeading
        favorites={props.favorites}
        shared={props.shared}
        readOnly={Boolean(props.readOnly)}
        currentId={currentItem?.id}
        hasPrev={hasPrev}
        hasNext={hasNext}
        onAddPage={props.onAddPage}
      />
      <div className={styles.rows} ref={listRef} style={windowStyle}>
        {rows.map((row) => (
          <PageTreeRow
            key={row.item.id}
            row={row}
            readOnly={Boolean(props.readOnly)}
            drag={drag}
            navigate={navigate}
            toggle={toggle}
          />
        ))}
      </div>
      <PageTreeEmpty
        empty={totalCount === 0}
        filtering={filtering}
        readOnly={Boolean(props.readOnly)}
        onAddPage={props.onAddPage}
      />
    </nav>
  );
}
