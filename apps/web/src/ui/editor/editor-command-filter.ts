export type EditorCommandGroup = "基本" | "メディア" | "高度なブロック";

export type CommandFilterEntry = {
  title: string;
  group: EditorCommandGroup;
  aliases: readonly string[];
};

function toHiragana(value: string): string {
  return value.replaceAll(/[\u30a1-\u30f6]/gu, (char) =>
    String.fromCharCode(char.charCodeAt(0) - 0x60),
  );
}

/** Normalize slash-menu search input across full-width, case, kana, and spaces. */
export function normalizeCommandQuery(value: string): string {
  return toHiragana(value.normalize("NFKC").toLowerCase()).replaceAll(/\s+/gu, " ").trim();
}

function scoreField(value: string, query: string, compactQuery: string): number {
  const normalized = normalizeCommandQuery(value);
  const compact = normalized.replaceAll(" ", "");
  if (normalized === query || compact === compactQuery) return 0;
  if (normalized.startsWith(query) || compact.startsWith(compactQuery)) return 1;
  if (normalized.includes(query) || compact.includes(compactQuery)) return 2;
  return 4;
}

function rankCommand(item: CommandFilterEntry, query: string, compactQuery: string): number {
  let best = scoreField(item.title, query, compactQuery);
  for (const alias of item.aliases) {
    best = Math.min(best, scoreField(alias, query, compactQuery));
  }
  if (best < 4) return best;
  return scoreField(item.group, query, compactQuery) < 4 ? 3 : 4;
}

const EDITOR_COMMAND_GROUPS: readonly EditorCommandGroup[] = ["基本", "メディア", "高度なブロック"];

function collectGroupBuckets<T extends CommandFilterEntry>(
  items: readonly T[],
  query: string,
  compactQuery: string,
) {
  const byGroup = new Map<
    EditorCommandGroup,
    { bestRank: number; buckets: [T[], T[], T[], T[]] }
  >();
  for (const group of EDITOR_COMMAND_GROUPS) {
    byGroup.set(group, { bestRank: 4, buckets: [[], [], [], []] });
  }
  for (const item of items) {
    const rank = rankCommand(item, query, compactQuery);
    const entry = byGroup.get(item.group);
    if (rank >= 4 || !entry) continue;
    entry.buckets[rank].push(item);
    if (rank < entry.bestRank) entry.bestRank = rank;
  }
  return byGroup;
}

/** Filter and rank block commands within each group so groups stay contiguous and unique. */
export function filterEditorBlockCommands<T extends CommandFilterEntry>(
  items: readonly T[],
  query: string,
): T[] {
  const normalized = normalizeCommandQuery(query);
  if (!normalized) return [...items];
  const compactQuery = normalized.replaceAll(" ", "");
  const byGroup = collectGroupBuckets(items, normalized, compactQuery);
  const matchingGroups = EDITOR_COMMAND_GROUPS.map((group) => ({
    entry: byGroup.get(group),
  }))
    .filter((item): item is { entry: { bestRank: number; buckets: [T[], T[], T[], T[]] } } =>
      Boolean(item.entry && item.entry.bestRank < 4),
    )
    .toSorted((a, b) => a.entry.bestRank - b.entry.bestRank);

  const result: T[] = [];
  for (const { entry } of matchingGroups) {
    result.push(...entry.buckets[0], ...entry.buckets[1], ...entry.buckets[2], ...entry.buckets[3]);
  }
  return result;
}
