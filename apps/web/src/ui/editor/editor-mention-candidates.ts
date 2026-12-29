import {
  type MentionDirectory,
  type MentionMember,
} from "@/application/pages/member-mention.client";
import {
  DEFAULT_PAGE_ICON,
  formatAncestorPath,
  normalizePageMentionTitle,
} from "@/application/pages/page-links-model";
import { normalizeCommandQuery } from "@/ui/editor/editor-command-filter";
import { buildPageTree } from "@/ui/pages/page-tree-model";
import { type IconName } from "@/ui/primitives/icon";
import { roleLabels } from "@/ui/workspaces/workspace-role-options.client";
import { type Item } from "@veylo/core";

export const MAX_MENTION_RESULTS = 50;

type MentionCandidateGroup = "ページ" | "メンバー";

export type MentionCandidateView = {
  key: string;
  targetId: string;
  group: MentionCandidateGroup;
  title: string;
  glyph?: string;
  iconName?: IconName;
  subtext?: string;
  badge?: string;
  current?: boolean;
  member?: MentionMember;
  duplicate?: boolean;
};

export type MentionGroupSection = {
  group: MentionCandidateGroup;
  entries: { item: MentionCandidateView; index: number }[];
};

export function groupMentionCandidates(
  items: readonly MentionCandidateView[],
): MentionGroupSection[] {
  const groups: MentionGroupSection[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    const last = groups.at(-1);
    if (last && last.group === item.group) {
      last.entries.push({ item, index });
    } else {
      groups.push({ group: item.group, entries: [{ item, index }] });
    }
  }
  return groups;
}

function scoreMentionField(value: string, query: string, compactQuery: string): number {
  const normalized = normalizeCommandQuery(value);
  if (!normalized) return 4;
  const compact = normalized.replaceAll(" ", "");
  if (normalized === query || compact === compactQuery) return 0;
  if (normalized.startsWith(query) || compact.startsWith(compactQuery)) return 1;
  if (normalized.includes(query) || compact.includes(compactQuery)) return 2;
  return 4;
}

function matchesAnyTag(tags: readonly string[], query: string, compactQuery: string): boolean {
  return tags.some((tag) => scoreMentionField(tag, query, compactQuery) < 4);
}

function computePageCandidateTier(
  item: Item,
  title: string,
  path: string,
  context: { normalized: string; compactQuery: string; selectedId: string | null },
): number | null {
  const { normalized, compactQuery, selectedId } = context;
  if (!normalized) {
    if (item.id === selectedId) return 2;
    return item.favorite ? 0 : 1;
  }
  const titleScore = scoreMentionField(title, normalized, compactQuery);
  if (titleScore <= 2) return titleScore;
  if (path && scoreMentionField(path, normalized, compactQuery) < 4) return 3;
  if (matchesAnyTag(item.tags, normalized, compactQuery)) return 3;
  return null;
}

type RankedPageCandidate = {
  item: Item;
  title: string;
  path: string;
  tier: number;
  favoriteOrder: number;
  treeOrder: number;
};

function compareRankedPages(a: RankedPageCandidate, b: RankedPageCandidate): number {
  return a.tier - b.tier || a.favoriteOrder - b.favoriteOrder || a.treeOrder - b.treeOrder;
}

/**
 * Filter and rank authorized workspace pages for `@` mention and `+` page link insertion.
 * Uses normalized Japanese/English matching across page title, ancestor path, and tags without
 * scanning uncached encrypted bodies or triggering network fetches.
 */
export function buildPageMentionCandidates(input: {
  items: readonly Item[];
  selectedId: string | null;
  query: string;
  limit?: number;
}): { candidates: MentionCandidateView[]; totalMatches: number } {
  const { items, selectedId, query, limit = MAX_MENTION_RESULTS } = input;
  const tree = buildPageTree(items);
  const normalized = normalizeCommandQuery(query);
  const compactQuery = normalized.replaceAll(" ", "");

  const ranked: RankedPageCandidate[] = [];
  for (const [treeOrder, { item }] of tree.nodes.entries()) {
    const title = normalizePageMentionTitle(item.title);
    const path = formatAncestorPath(item, tree.pageById);
    const tier = computePageCandidateTier(item, title, path, {
      normalized,
      compactQuery,
      selectedId,
    });
    if (tier === null) continue;
    ranked.push({
      item,
      title,
      path,
      tier,
      favoriteOrder: item.favorite ? 0 : 1,
      treeOrder,
    });
  }

  const sorted = ranked.toSorted(compareRankedPages);
  const candidates: MentionCandidateView[] = sorted
    .slice(0, limit)
    .map(({ item, title, path }) => ({
      key: `page:${item.id}`,
      targetId: item.id,
      group: "ページ",
      title,
      glyph: item.icon || DEFAULT_PAGE_ICON,
      ...(path ? { subtext: path } : {}),
      ...(item.id === selectedId ? { badge: "現在", current: true } : {}),
    }));
  return { candidates, totalMatches: sorted.length };
}

export function buildMemberMentionCandidates(
  directory: MentionDirectory,
  query: string,
): MentionCandidateView[] {
  const normalized = normalizeCommandQuery(query);
  const entries = Array.from(directory.members.values());
  const counts = new Map<string, number>();
  for (const member of entries) {
    const name = normalizeCommandQuery(member.displayName);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return entries
    .filter((member) => normalizeCommandQuery(member.displayName).includes(normalized))
    .map((member) => {
      const duplicate = counts.get(normalizeCommandQuery(member.displayName)) !== 1;
      const role = member.role === "owner" ? "所有者" : roleLabels[member.role];
      return {
        key: `member:${member.userId}`,
        group: "メンバー",
        targetId: member.userId,
        title: member.displayName,
        member,
        duplicate,
        subtext: duplicate ? `${role} · 同名（↑↓ またはタップで選択）` : role,
      };
    });
}
