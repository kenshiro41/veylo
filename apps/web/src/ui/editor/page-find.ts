export type TitleSearchMatch = {
  readonly kind: "title";
  readonly start: number;
  readonly end: number;
};

export type BodySearchMatch = {
  readonly kind: "body";
  readonly from: number;
  readonly to: number;
  readonly replaceable: boolean;
};

export type PageSearchMatch = TitleSearchMatch | BodySearchMatch;

export type ProseMirrorNodeLike = {
  readonly isTextblock: boolean;
  readonly isText: boolean;
  readonly text?: string;
  readonly type?: { readonly name: string };
  readonly attrs?: Record<string, unknown>;
  forEach(callback: (child: ProseMirrorNodeLike, offset: number, index: number) => void): void;
};

export type ProseMirrorDocLike = {
  descendants(callback: (node: ProseMirrorNodeLike, pos: number) => boolean | undefined): void;
};

export type TitleSegment = {
  readonly key: number;
  readonly text: string;
  readonly state: "plain" | "match" | "active";
};

type TextRun = {
  readonly start: number;
  readonly end: number;
  readonly docStart: number;
  readonly atomNodeSize?: number;
};

function buildLowerCaseMap(text: string): { lower: string; starts: number[]; ends: number[] } {
  let lower = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const folded = text[index].toLowerCase();
    for (let offset = 0; offset < folded.length; offset++) {
      starts.push(index);
      ends.push(index + 1);
    }
    lower += folded;
  }
  return { lower, starts, ends };
}

function scanLowerMatches(lowerText: string, lowerQuery: string): { start: number; end: number }[] {
  const matches: { start: number; end: number }[] = [];
  let cursor = 0;
  while (cursor <= lowerText.length - lowerQuery.length) {
    const index = lowerText.indexOf(lowerQuery, cursor);
    if (index === -1) break;
    const end = index + lowerQuery.length;
    matches.push({ start: index, end });
    cursor = end;
  }
  return matches;
}

export function findTextMatches(text: string, query: string): { start: number; end: number }[] {
  if (query.length === 0 || text.length === 0) return [];
  const lowerQuery = query.toLowerCase();
  if (lowerQuery.length === 0) return [];
  const lowerText = text.toLowerCase();
  if (lowerText.length === text.length) {
    return scanLowerMatches(lowerText, lowerQuery);
  }
  const mapped = buildLowerCaseMap(text);
  const raw = scanLowerMatches(mapped.lower, lowerQuery);
  return raw.map(({ start, end }) => ({
    start: mapped.starts[start] ?? 0,
    end: mapped.ends[end - 1] ?? text.length,
  }));
}

export function findTitleMatches(title: string, query: string): TitleSearchMatch[] {
  return findTextMatches(title, query).map(({ start, end }) => ({
    kind: "title",
    start,
    end,
  }));
}

function mapRunOffset(runs: readonly TextRun[], target: number, inclusiveEnd: boolean): number {
  const lookup = inclusiveEnd ? target - 1 : target;
  for (const run of runs) {
    if (lookup >= run.start && lookup < run.end) {
      if (run.atomNodeSize !== undefined) {
        return inclusiveEnd ? run.docStart + run.atomNodeSize : run.docStart;
      }
      return run.docStart + (target - run.start);
    }
  }
  const last = runs.at(-1);
  if (!last) return 0;
  return last.atomNodeSize !== undefined
    ? last.docStart + last.atomNodeSize
    : last.docStart + (last.end - last.start);
}

function resolveInlineAtomText(
  child: ProseMirrorNodeLike,
  resolvePageTitle?: (pageId: string, fallbackTitle: string) => string,
): string | null {
  if (child.type?.name !== "pageMention") return null;
  const pageId = typeof child.attrs?.pageId === "string" ? child.attrs.pageId : "";
  const fallback = typeof child.attrs?.fallbackTitle === "string" ? child.attrs.fallbackTitle : "";
  const resolved = resolvePageTitle ? resolvePageTitle(pageId, fallback) : fallback;
  return resolved || null;
}

function overlapsAtomRun(runs: readonly TextRun[], start: number, end: number): boolean {
  for (const run of runs) {
    if (run.atomNodeSize === undefined) continue;
    if (start < run.end && end > run.start) return true;
  }
  return false;
}

function extractTextblockMatches(
  block: ProseMirrorNodeLike,
  contentStart: number,
  query: string,
  resolvePageTitle?: (pageId: string, fallbackTitle: string) => string,
): BodySearchMatch[] {
  const runs: TextRun[] = [];
  let text = "";
  block.forEach((child, offset) => {
    if (child.isText && child.text) {
      const start = text.length;
      text += child.text;
      runs.push({ start, end: text.length, docStart: contentStart + offset });
      return;
    }
    const atomText = resolveInlineAtomText(child, resolvePageTitle);
    if (atomText) {
      const start = text.length;
      text += atomText;
      runs.push({ start, end: text.length, docStart: contentStart + offset, atomNodeSize: 1 });
      return;
    }
    text += "\uFFFC";
  });
  if (runs.length === 0) return [];
  return findTextMatches(text, query).map(({ start, end }) => ({
    kind: "body",
    from: mapRunOffset(runs, start, false),
    to: mapRunOffset(runs, end, true),
    replaceable: !overlapsAtomRun(runs, start, end),
  }));
}

export function findBodyMatches(
  doc: ProseMirrorDocLike,
  query: string,
  resolvePageTitle?: (pageId: string, fallbackTitle: string) => string,
): BodySearchMatch[] {
  if (query.length === 0) return [];
  const matches: BodySearchMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const blockMatches = extractTextblockMatches(node, pos + 1, query, resolvePageTitle);
    for (const match of blockMatches) matches.push(match);
    return false;
  });
  return matches;
}

export function findPageMatches(
  title: string,
  doc: ProseMirrorDocLike | null,
  query: string,
  resolvePageTitle?: (pageId: string, fallbackTitle: string) => string,
): PageSearchMatch[] {
  if (query.length === 0) return [];
  const titleMatches = findTitleMatches(title, query);
  const bodyMatches = doc ? findBodyMatches(doc, query, resolvePageTitle) : [];
  return [...titleMatches, ...bodyMatches];
}

export function clampMatchIndex(current: number, total: number): number {
  if (total <= 0) return 0;
  if (current < 0) return 0;
  return current >= total ? total - 1 : current;
}

export function stepMatchIndex(current: number, total: number, delta: 1 | -1): number {
  if (total <= 0) return 0;
  return (current + delta + total) % total;
}

export function splitTitleHighlights(
  title: string,
  matches: readonly TitleSearchMatch[],
  activeMatch: PageSearchMatch | undefined,
): TitleSegment[] {
  if (matches.length === 0) return [];
  const segments: TitleSegment[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      segments.push({ key: cursor, text: title.slice(cursor, match.start), state: "plain" });
    }
    const active =
      activeMatch?.kind === "title" &&
      activeMatch.start === match.start &&
      activeMatch.end === match.end;
    segments.push({
      key: match.start,
      text: title.slice(match.start, match.end),
      state: active ? "active" : "match",
    });
    cursor = match.end;
  }
  if (cursor < title.length) {
    segments.push({ key: cursor, text: title.slice(cursor), state: "plain" });
  }
  return segments;
}
