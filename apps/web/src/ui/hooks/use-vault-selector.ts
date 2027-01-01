import { type VaultState, useVault } from "@/application/vault-state.client";
import { type Item } from "@veylo/core";

const EMPTY_TAGS: string[] = [];
const sortedTagsCache = new WeakMap<readonly Item[], string[]>();

export function sortedTags(items: readonly Item[]): string[] {
  if (items.length === 0) return EMPTY_TAGS;
  const cached = sortedTagsCache.get(items);
  if (cached) return cached;
  const unique = new Set<string>();
  for (const page of items) {
    for (const tag of page.tags) unique.add(tag);
  }
  const sorted = Array.from(unique).toSorted();
  sortedTagsCache.set(items, sorted);
  return sorted;
}

export function useVaultSelector<T>(
  selector: (state: VaultState) => T,
  isEqual: (previous: T, next: T) => boolean,
): T {
  return useVault(selector, { compare: isEqual });
}

function samePageMetadata(a: Item, b: Item) {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.icon === b.icon &&
    a.favorite === b.favorite &&
    a.locked === b.locked &&
    a.template === b.template &&
    a.parentId === b.parentId &&
    a.order === b.order
  );
}

function sameStringArray(a: string[], b: string[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

function sameTreeItem(a: Item, b: Item, includeTags: boolean) {
  return samePageMetadata(a, b) && (!includeTags || sameStringArray(a.tags, b.tags));
}

export function sameTreeItems(
  previous: Item[],
  next: Item[],
  includeBlocks: boolean,
  includeTags: boolean,
) {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    if (previous[index] === next[index]) continue;
    if (includeBlocks || !sameTreeItem(previous[index], next[index], includeTags)) return false;
  }
  return true;
}

export function sameParentItems(previous: Item[], next: Item[]) {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    const a = previous[index];
    const b = next[index];
    if (a.id !== b.id || a.title !== b.title || a.parentId !== b.parentId || a.order !== b.order) {
      return false;
    }
  }
  return true;
}
