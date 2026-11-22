import { useEffect, useState, type CSSProperties, type ComponentProps } from "react";
import { orderedPages, type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";
import { useVault, movePage } from "../application/vault.client";
import { Icon } from "./icon";
import { run } from "./use-async-action";
import { sameTreeItems, useVaultSelector } from "./use-vault-selector";
function isAttachmentType(type: unknown) {
  return type === "file" || type === "image" || type === "video" || type === "audio";
}
function attachmentText(node: Record<string, unknown>): string[] {
  const text: string[] = [];
  if (isAttachmentType(node.type) && isRecord(node.props)) {
    const props = node.props;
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
  if (!isRecord(value)) return "";
  const node = value;
  if (typeof node.text === "string") return node.text;
  if (Array.isArray(node.rows)) return node.rows.map(searchableText).join("\n");
  if (Array.isArray(node.cells)) return node.cells.map(searchableText).join("\t");
  const text = [searchableText(node.content)];
  text.push(...attachmentText(node));
  if (Array.isArray(node.children)) text.push(...node.children.map(searchableText));
  return text.join("\n");
}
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
  const matchesSearch = (item: Item) =>
    !search ||
    `${item.title} ${item.tags.join(" ")} ${item.blocks.map(searchableText).join("\n")}`
      .toLowerCase()
      .includes(search);
  useEffect(
    () =>
      useVault.subscribe((state, previous) => {
        if (state.selected === previous.selected || !state.selected) return;
        const items = new Map(state.items.map((page) => [page.id, page]));
        const reveal = ancestors(items.get(state.selected), items);
        setCollapsed((current) => {
          const next = new Set([...current].filter((id) => !reveal.has(id)));
          return current.size === next.size ? current : next;
        });
      }),
    [],
  );
  const navigate: ButtonEvents["onClick"] = (event) => {
    const item = pageById.get(event.currentTarget.value);
    if (item) choose(item);
  };
  const move: ButtonEvents["onKeyDown"] = (event) => {
    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const id = event.currentTarget.value;
    const item = pageById.get(id);
    if (!item) return;
    const siblings = pages.filter((page) => page.parentId === item.parentId);
    const direction = event.key === "ArrowUp" ? -1 : 1;
    const index = siblings.findIndex((page) => page.id === id) + direction;
    const target = index < 0 ? undefined : siblings.at(index);
    if (target) run(() => movePage(id, target.id, direction < 0 ? "before" : "after"));
  };
  const visible = pages.flatMap((item) => {
    if ((favorites && !item.favorite) || (tag && !item.tags.includes(tag)) || !matchesSearch(item))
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
  return { rows, drag, navigate, move, toggle };
}
export function PageTree(props: PageTreeProps) {
  const { rows, drag, navigate, move, toggle } = usePageTree(props);
  return (
    <nav className="page-tree" aria-label="ページ一覧">
      {rows.map(({ item, style, title, expanded, hasChildren, current, dragging, placement }) => {
        return (
          <div className="page-tree-entry" key={item.id} style={style}>
            <button
              type="button"
              className={`page-link ${current ? "selected" : ""}`}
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
              <span className="page-icon">{item.icon}</span>
              <span>{title}</span>
              {item.favorite && <Icon name="star" size={12} />}
            </button>
            {hasChildren && (
              <button
                type="button"
                value={item.id}
                className={`page-toggle ${expanded ? "expanded" : ""}`}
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
      {!rows.length && (
        <p className="sidebar-empty">
          {props.query ? "見つかりませんでした" : "まだページがありません"}
        </p>
      )}
    </nav>
  );
}
