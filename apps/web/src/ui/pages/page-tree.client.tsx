import { useEffect, useState, type CSSProperties, type ComponentProps } from "react";
import { matchesPageSearch } from "@/application/pages/page-search.client";
import { useVault, movePage } from "@/application/vault.client";
import { run } from "@/ui/hooks/use-async-action";
import { sameTreeItems, useVaultSelector } from "@/ui/hooks/use-vault-selector";
import { Button } from "@/ui/primitives/button.client";
import { Icon } from "@/ui/primitives/icon";
import { orderedPages, type Item } from "@veylo/core";
import styles from "@/ui/pages/page-tree.module.css";

type Drop = { id: string; placement: "before" | "after" };
type PageTreeProps = {
  readOnly?: boolean;
  query: string;
  favorites: boolean;
  tag: string;
  choose: (item: Item) => void;
};
type ButtonEvents = ComponentProps<"button">;
const dragType = "application/x-veylo-page";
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
function usePageDrag(pageById: Map<string, Item>) {
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop | null>(null);
  const clear = () => {
    setDragged(null);
    setDrop(null);
  };
  const start: ButtonEvents["onDragStart"] = (event) => {
    const id = event.currentTarget.value;
    window.dispatchEvent(new Event("veylo:flush"));
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(dragType, id);
    setDragged(id);
  };
  const over: ButtonEvents["onDragOver"] = (event) => {
    const id = event.currentTarget.value;
    const source = dragged ? pageById.get(dragged) : undefined;
    const target = pageById.get(id);
    if (!source || !target || source.id === id || source.parentId !== target.parentId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    const rect = event.currentTarget.getBoundingClientRect();
    const placement = event.clientY < rect.y + rect.height / 2 ? "before" : "after";
    setDrop((current) =>
      current?.id === id && current.placement === placement ? current : { id, placement },
    );
  };
  const leave: ButtonEvents["onDragLeave"] = (event) => {
    const target = event.relatedTarget;
    if (target instanceof Node && event.currentTarget.contains(target)) return;
    const id = event.currentTarget.value;
    setDrop((current) => (current?.id === id ? null : current));
  };
  const finish: ButtonEvents["onDrop"] = (event) => {
    event.preventDefault();
    const id = event.dataTransfer.getData(dragType);
    if (id === dragged && drop?.id === event.currentTarget.value)
      run(() => movePage(id, drop.id, drop.placement));
    clear();
  };
  return { dragged, drop, start, over, leave, finish, clear };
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

function PageOrderControls({ item, pages }: { item: Item; pages: readonly Item[] }) {
  const { up, down } = usePageOrderControls(item.id);
  return (
    <fieldset className={styles.orderControls}>
      <legend>選択ページの並べ替え</legend>
      <Button
        size="sm"
        label="上へ移動"
        aria-disabled={!siblingTarget(pages, item.id, -1)}
        onClick={up}
      />
      <Button
        size="sm"
        label="下へ移動"
        aria-disabled={!siblingTarget(pages, item.id, 1)}
        onClick={down}
      />
    </fieldset>
  );
}

const move: ButtonEvents["onKeyDown"] = (event) => {
  if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  moveSibling(event.currentTarget.value, event.key === "ArrowUp" ? -1 : 1);
};

function usePageTree({ query, favorites, tag, choose }: PageTreeProps) {
  const selected = useVault((state) => state.selected);
  const treeItems = useVaultSelector(
    (state) => state.items,
    (previous, next) => sameTreeItems(previous, next, Boolean(query), Boolean(tag)),
  );
  const pages = orderedPages(treeItems);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const pageById = new Map(pages.map((page) => [page.id, page]));
  const parents = new Set(pages.map((page) => page.parentId));
  const drag = usePageDrag(pageById);
  const filtering = Boolean(query || tag || favorites);
  const search = query.toLowerCase();
  useEffect(() => {
    let lastSelected = useVault.getState().selected;
    return useVault.subscribe((state) => {
      if (state.selected === lastSelected) return;
      lastSelected = state.selected;
      if (!state.selected) return;
      const items = new Map(state.items.map((page) => [page.id, page]));
      const reveal = ancestors(items.get(state.selected), items);
      setCollapsed((current) => {
        const next = new Set([...current].filter((id) => !reveal.has(id)));
        return current.size === next.size ? current : next;
      });
    });
  }, []);
  const navigate: ButtonEvents["onClick"] = (event) => {
    const item = pageById.get(event.currentTarget.value);
    if (item) choose(item);
  };
  const visible = pages.flatMap((item) => {
    if (
      (favorites && !item.favorite) ||
      (tag && !item.tags.includes(tag)) ||
      !matchesPageSearch(item, search)
    )
      return [];
    const lineage = ancestors(item, pageById);
    if (!filtering && collapsed.size && [...lineage].some((id) => collapsed.has(id))) return [];

    return [{ item, depth: lineage.size }];
  });
  const rows = visible.map(({ item, depth }) => {
    const style: CSSProperties & { "--page-depth": number } = {
      "--page-depth": Math.min(8, depth),
    };
    return {
      item,
      style,
      title: item.title || "無題",
      expanded: !collapsed.has(item.id),
      hasChildren: !filtering && parents.has(item.id),
      current: selected === item.id,
      dragging: drag.dragged === item.id || undefined,
      placement: drag.drop?.id === item.id ? drag.drop.placement : undefined,
    };
  });
  const toggle: ButtonEvents["onClick"] = (event) => {
    const id = event.currentTarget.value;
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  };
  return { rows, pages, drag, navigate, toggle, filtering };
}
function PageTreeEmpty({ empty, filtering }: { empty: boolean; filtering: boolean }) {
  return (
    <>
      <output className={styles.empty} aria-label="ページ検索結果">
        {empty && filtering ? "見つかりませんでした" : ""}
      </output>
      {empty && !filtering && <p className={styles.empty}>まだページがありません</p>}
    </>
  );
}

export function PageTree(props: PageTreeProps) {
  const { rows, pages, drag, navigate, toggle, filtering } = usePageTree(props);
  const currentItem = rows.find((row) => row.current)?.item;
  return (
    <nav className={styles.tree} aria-label="ページ一覧">
      {!props.readOnly && currentItem && <PageOrderControls item={currentItem} pages={pages} />}
      {rows.map(({ item, style, title, expanded, hasChildren, current, dragging, placement }) => {
        return (
          <div className={styles.entry} key={item.id} style={style}>
            <button
              type="button"
              className={`${styles.link} ${current ? styles.linkSelected : ""}`}
              data-testid="page-link"
              aria-current={current ? "page" : undefined}
              value={item.id}
              draggable={!props.readOnly}
              title={props.readOnly ? title : `${title} — ドラッグ、またはAlt＋↑↓で並べ替え`}
              data-dragging={dragging}
              data-drop={placement}
              onDragStart={drag.start}
              onDragOver={drag.over}
              onDragLeave={drag.leave}
              onDrop={drag.finish}
              onDragEnd={drag.clear}
              onKeyDown={props.readOnly ? undefined : move}
              onClick={navigate}
            >
              <span className={styles.icon}>{item.icon}</span>
              <span className={styles.title} data-testid="page-link-title">
                {title}
              </span>
              {item.favorite && (
                <span className={styles.favoriteIcon} aria-hidden="true">
                  <Icon name="star" size={12} />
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
                <Icon name="chevron" size={12} />
              </button>
            )}
          </div>
        );
      })}
      <PageTreeEmpty empty={!rows.length} filtering={filtering} />
    </nav>
  );
}
