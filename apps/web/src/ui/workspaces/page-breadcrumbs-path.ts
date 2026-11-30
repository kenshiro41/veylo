import { type VaultState } from "@/application/vault-state.client";
import { sameParentItems } from "@/ui/hooks/use-vault-selector";
import { type Item } from "@veylo/core";

export type Crumb = Pick<Item, "id" | "title">;
type PageMetadata = Pick<Item, "id" | "title" | "parentId">;
type PathState = Pick<VaultState, "items" | "selected">;

function indexPages(items: Item[]) {
  return new Map(items.map(({ id, title, parentId }) => [id, { id, title, parentId }]));
}

function pathFromIndex(pages: Map<string, PageMetadata>, selected: string | null): Crumb[] {
  const path: Crumb[] = [];
  const visited = new Set<string>();
  let item = selected ? pages.get(selected) : undefined;
  while (item && !visited.has(item.id)) {
    visited.add(item.id);
    path.push({ id: item.id, title: item.title || "無題" });
    item = item.parentId ? pages.get(item.parentId) : undefined;
  }
  return path.toReversed();
}

function samePath(a: Crumb[], b: Crumb[]) {
  return (
    a.length === b.length && a.every((page, i) => page.id === b[i].id && page.title === b[i].title)
  );
}

// One selector per mounted breadcrumb. Keep only the latest items reference and metadata index.
export function createPagePathSelector() {
  let previousItems: Item[] = [];
  let previousSelected: string | null = null;
  let pages = new Map<string, PageMetadata>();
  let path: Crumb[] = [];
  return ({ items, selected }: PathState): Crumb[] => {
    if (items === previousItems && selected === previousSelected) return path;
    const metadataChanged = !sameParentItems(previousItems, items);
    previousItems = items;
    if (!metadataChanged && selected === previousSelected) return path;
    if (metadataChanged) pages = indexPages(items);
    previousSelected = selected;
    const next = pathFromIndex(pages, selected);
    if (!samePath(path, next)) path = next;
    return path;
  };
}
