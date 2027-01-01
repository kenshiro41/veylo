import { parsePageQuery, pageFilterPredicate } from "@/application/pages/page-query";
import { isMacPlatform } from "@/ui/keyboard-shortcuts";
import { buildPageTree } from "@/ui/pages/page-tree-model";
import {
  filterQuickOpenCommands,
  parseQuickOpenQuery,
  type QuickOpenCommand,
  type QuickOpenQueryMode,
} from "@/ui/pages/quick-open-commands";
import { type QuickOpenScopeBoundary, quickOpenScopeChanged, sessionInvalidated } from "@/ui/panel";
import { type Item } from "@veylo/core";

export const MAX_QUICK_OPEN_RESULTS = 50;

export type QuickOpenEntry = {
  item: Item;
  title: string;
  path: string;
  uncached: boolean;
  current: boolean;
  recent: boolean;
};

export type QuickOpenResult = {
  mode: QuickOpenQueryMode;
  entries: QuickOpenEntry[];
  commands: QuickOpenCommand[];
  totalMatches: number;
  uncachedCount: number;
};

type QuickOpenScopeState = QuickOpenScopeBoundary & {
  phase: "loading" | "setup" | "locked" | "open";
  selected: string | null;
};

export type RecentPageHistory = {
  record: (state: QuickOpenScopeState) => void;
  ids: (state: QuickOpenScopeState) => string[];
  clear: () => void;
};

function ancestorPath(item: Item, pageById: ReadonlyMap<string, Item>): string {
  const names: string[] = [];
  const visited = new Set<string>([item.id]);
  let parentId = item.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = pageById.get(parentId);
    if (!parent) break;
    names.push(parent.title || "無題");
    parentId = parent.parentId;
  }
  return names.toReversed().join(" / ");
}

function buildRecentRank(
  recentIds: readonly string[],
  pageById: ReadonlyMap<string, Item>,
): Map<string, number> {
  const rank = new Map<string, number>();
  for (const id of recentIds) {
    if (!pageById.has(id) || rank.has(id)) continue;
    rank.set(id, rank.size);
  }
  return rank;
}

function matchTier(item: Item, search: string): number {
  const titleLower = item.title.toLowerCase();
  if (titleLower === search) return 0;
  if (titleLower.startsWith(search)) return 1;
  if (titleLower.includes(search)) return 2;
  if (item.tags.some((tag) => tag.toLowerCase().includes(search))) return 3;
  return 4;
}

type RankedNode = {
  item: Item;
  tier: number;
  recentOrder: number;
  favoriteOrder: number;
  treeOrder: number;
};

function compareRanked(a: RankedNode, b: RankedNode): number {
  return (
    a.tier - b.tier ||
    a.recentOrder - b.recentOrder ||
    a.favoriteOrder - b.favoriteOrder ||
    a.treeOrder - b.treeOrder
  );
}

function emptyTier(item: Item, selectedId: string | null, recentIndex: number | undefined): number {
  if (item.id === selectedId) return 2;
  if (recentIndex !== undefined) return 0;
  return item.favorite ? 1 : 2;
}

function rankNodes(
  nodes: readonly { item: Item }[],
  context: {
    search: string;
    include: (item: Item) => boolean;
    selectedId: string | null;
    recentRank: ReadonlyMap<string, number>;
    matchesSearch: (item: Item, search: string) => boolean;
  },
): RankedNode[] {
  const { search, selectedId, recentRank, matchesSearch } = context;
  const ranked: RankedNode[] = [];
  for (const [treeOrder, { item }] of nodes.entries()) {
    if (!context.include(item)) continue;
    if (search && !matchesSearch(item, search)) continue;
    const recentIndex = recentRank.get(item.id);
    ranked.push({
      item,
      tier: search ? matchTier(item, search) : emptyTier(item, selectedId, recentIndex),
      recentOrder: recentIndex ?? Number.MAX_SAFE_INTEGER,
      favoriteOrder: item.favorite ? 0 : 1,
      treeOrder,
    });
  }
  return ranked.toSorted(compareRanked);
}

export function buildQuickOpenResults(input: {
  items: readonly Item[];
  uncachedIds: ReadonlySet<string>;
  selectedId: string | null;
  recentIds: readonly string[];
  query: string;
  updatedAt?: (id: string) => number | undefined;
  matchesSearch: (item: Item, search: string) => boolean;
  commands?: readonly QuickOpenCommand[];
}): QuickOpenResult {
  const { items, uncachedIds, selectedId, recentIds, query, matchesSearch, commands = [] } = input;
  const parsed = parseQuickOpenQuery(query);
  if (parsed.mode === "commands") {
    return {
      mode: "commands",
      entries: [],
      commands: filterQuickOpenCommands(commands, parsed.search),
      totalMatches: 0,
      uncachedCount: 0,
    };
  }
  const tree = buildPageTree(items);
  const recentRank = buildRecentRank(recentIds, tree.pageById);
  let uncachedCount = 0;
  for (const item of items) {
    if (uncachedIds.has(item.id)) uncachedCount++;
  }
  const pageQuery = parsePageQuery(parsed.search);
  const search = pageQuery.search.toLowerCase();
  const ranked = rankNodes(tree.nodes, {
    search,
    include: pageFilterPredicate(pageQuery.filters, uncachedIds, input.updatedAt),
    selectedId,
    recentRank,
    matchesSearch,
  });
  const entries = ranked.slice(0, MAX_QUICK_OPEN_RESULTS).map(({ item }) => ({
    item,
    title: item.title || "無題",
    path: ancestorPath(item, tree.pageById),
    uncached: uncachedIds.has(item.id),
    current: item.id === selectedId,
    recent: recentRank.has(item.id),
  }));
  const matchedCommands =
    parsed.search && !pageQuery.filters.length
      ? filterQuickOpenCommands(commands, parsed.search)
      : [];
  return {
    mode: "pages",
    entries,
    commands: matchedCommands,
    totalMatches: ranked.length,
    uncachedCount,
  };
}

function cloneScopeState(state: QuickOpenScopeState): QuickOpenScopeState {
  return {
    phase: state.phase,
    accountId: state.accountId,
    workspaceId: state.workspaceId,
    selected: state.selected,
    session: state.session
      ? {
          userId: state.session.userId,
          deviceId: state.session.deviceId,
          approved: state.session.approved,
        }
      : null,
  };
}

function isSessionInvalidatedInSameWorkspace(
  previous: QuickOpenScopeState,
  next: QuickOpenScopeState,
): boolean {
  return (
    sessionInvalidated(previous.session, next.session) &&
    next.accountId === previous.accountId &&
    next.workspaceId === previous.workspaceId
  );
}

function initialRecentIds(selected: string | null): string[] {
  return selected ? [selected] : [];
}

export function createRecentPageHistory(max = 20): RecentPageHistory {
  let lastState: QuickOpenScopeState | null = null;
  let recentIds: string[] = [];

  const clear = () => {
    lastState = null;
    recentIds = [];
  };

  const record = (state: QuickOpenScopeState) => {
    if (state.phase !== "open") {
      clear();
      return;
    }
    if (!lastState) {
      lastState = cloneScopeState(state);
      recentIds = initialRecentIds(state.selected);
      return;
    }
    if (quickOpenScopeChanged(lastState, state)) {
      const invalidatedSameWorkspace = isSessionInvalidatedInSameWorkspace(lastState, state);
      clear();
      lastState = cloneScopeState(state);
      recentIds = invalidatedSameWorkspace ? [] : initialRecentIds(state.selected);
      return;
    }
    const previousSelected = lastState.selected;
    lastState = cloneScopeState(state);
    if (!state.selected || state.selected === previousSelected) return;
    recentIds = [state.selected, ...recentIds.filter((id) => id !== state.selected)].slice(0, max);
  };

  const ids = (state: QuickOpenScopeState) => {
    if (state.phase !== "open" || !lastState || quickOpenScopeChanged(lastState, state)) {
      return [];
    }
    return [...recentIds];
  };

  return { record, ids, clear };
}

export type QuickOpenShortcutEvent = Pick<
  KeyboardEvent,
  | "key"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "shiftKey"
  | "isComposing"
  | "repeat"
  | "defaultPrevented"
>;

export function isQuickOpenShortcut(event: QuickOpenShortcutEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.repeat) return false;
  if (event.altKey || event.shiftKey) return false;
  if (event.ctrlKey === event.metaKey) return false;
  return event.key.toLowerCase() === "k";
}

export function quickOpenShortcutHint(): string {
  return isMacPlatform() ? "⌘K" : "Ctrl+K";
}
