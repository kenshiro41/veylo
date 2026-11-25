import { type Item } from "@veylo/core";
import { useRef } from "react";
import { type VaultState } from "../../application/vault-state.client";
import { useVault } from "../../application/vault.client";

export function sortedTags(items: Item[]): string[] {
  return Array.from(new Set(items.flatMap((page) => page.tags))).toSorted();
}

export function useVaultSelector<T>(
  selector: (state: VaultState) => T,
  isEqual: (previous: T, next: T) => boolean,
): T {
  const cached = useRef<{ value: T } | undefined>(undefined);
  return useVault((state) => {
    const next = selector(state);
    if (cached.current && isEqual(cached.current.value, next)) return cached.current.value;
    cached.current = { value: next };
    return next;
  });
}

function samePageMetadata(a: Item, b: Item) {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.icon === b.icon &&
    a.favorite === b.favorite &&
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
  if (includeBlocks || previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    if (!sameTreeItem(previous[index], next[index], includeTags)) return false;
  }
  return true;
}

export function sameParentItems(previous: Item[], next: Item[]) {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index++) {
    const a = previous[index];
    const b = next[index];
    if (a.id !== b.id || a.title !== b.title || a.parentId !== b.parentId || a.order !== b.order)
      return false;
  }
  return true;
}
