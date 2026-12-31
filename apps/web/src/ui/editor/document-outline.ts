import {
  extractDocumentHeadings,
  type TocHeadingEntry,
} from "@/application/pages/editor-block-models";

const OUTLINE_MAX_HEADING_LEVEL = 3 as const;

export type OutlineHeadingEntry = TocHeadingEntry;

export type HeadingPosition = {
  id: string;
  top: number;
};

export type ActiveHeadingOptions = {
  activationLine: number;
  viewportBottom?: number;
  atBottom?: boolean;
};

/** Extract H1-H3 headings for the page outline panel in document order. */
export function extractOutlineHeadings(
  blocks: readonly unknown[],
  resolveMentionTitle?: (pageId: string, fallbackTitle: string) => string,
): OutlineHeadingEntry[] {
  return extractDocumentHeadings(blocks, {
    maxLevel: OUTLINE_MAX_HEADING_LEVEL,
    resolveMentionTitle,
  });
}

export function outlineEntriesEqual(
  left: readonly OutlineHeadingEntry[],
  right: readonly OutlineHeadingEntry[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index];
    const b = right[index];
    if (
      a.id !== b.id ||
      a.level !== b.level ||
      a.text !== b.text ||
      a.depth !== b.depth ||
      a.duplicateIndex !== b.duplicateIndex
    ) {
      return false;
    }
  }
  return true;
}

export function formatOutlineHeadingLabel(entry: OutlineHeadingEntry): string {
  return entry.duplicateIndex > 0
    ? `${entry.text}（見出し${entry.level}・${entry.duplicateIndex + 1}）`
    : `${entry.text}（見出し${entry.level}）`;
}

/**
 * Determine which heading currently owns the scroll viewport.
 * Selects the last heading whose top edge has crossed `activationLine`, falling back to the
 * first heading at the top of the document and promoting the last visible heading when scrolled
 * all the way to the bottom of a scrollable document.
 */
export function computeActiveHeadingId(
  positions: readonly HeadingPosition[],
  options: ActiveHeadingOptions,
): string | null {
  if (positions.length === 0) return null;
  if (options.atBottom) {
    const limit = options.viewportBottom ?? Number.POSITIVE_INFINITY;
    for (let index = positions.length - 1; index >= 0; index--) {
      if (positions[index].top <= limit) return positions[index].id;
    }
  }
  let activeId: string | null = null;
  for (const position of positions) {
    if (position.top <= options.activationLine) {
      activeId = position.id;
    } else {
      break;
    }
  }
  return activeId ?? positions[0].id;
}

export function computeHeadingScrollTop(input: {
  elementTop: number;
  scrollY: number;
  stickyOffset: number;
  padding?: number;
}): number {
  const padding = input.padding ?? 16;
  return Math.max(0, Math.round(input.scrollY + input.elementTop - input.stickyOffset - padding));
}
