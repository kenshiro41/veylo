import {
  type BodySearchMatch,
  clampMatchIndex,
  findPageMatches,
  type PageSearchMatch,
  type ProseMirrorDocLike,
  type TitleSearchMatch,
} from "@/ui/editor/page-find";
import type { EditorReplaceTarget } from "@/ui/editor/page-find-dom.client";

const MAX_TITLE_LENGTH = 300;
const emptyMatches: readonly PageSearchMatch[] = [];

export function applyTitleReplace(
  title: string,
  matches: readonly TitleSearchMatch[],
  replacement: string,
): string {
  const safeReplacement = replacement.replace(/[\r\n]+/g, " ");
  let next = title;
  for (let index = matches.length - 1; index >= 0; index--) {
    const match = matches[index];
    next = next.slice(0, match.start) + safeReplacement + next.slice(match.end);
  }
  return next.slice(0, MAX_TITLE_LENGTH);
}

export type DerivedSearchSnapshot = {
  canReplace: boolean;
  replaceOpen: boolean;
  matches: readonly PageSearchMatch[];
  activeIndex: number;
  activeMatch: PageSearchMatch | undefined;
  titleMatches: TitleSearchMatch[];
  replaceableBodyMatches: BodySearchMatch[];
  canReplaceCurrent: boolean;
  canReplaceAll: boolean;
};

export function deriveSearchSnapshot({
  title,
  readOnly,
  onCommitTitle,
  open,
  replaceOpenFlag,
  query,
  rawIndex,
  doc,
  replaceTarget,
  resolveMentionTitle,
}: {
  title: string;
  readOnly: boolean;
  onCommitTitle?: (title: string) => void;
  open: boolean;
  replaceOpenFlag: boolean;
  query: string;
  rawIndex: number;
  doc: ProseMirrorDocLike | null;
  replaceTarget: EditorReplaceTarget | null;
  resolveMentionTitle: (pageId: string, fallbackTitle: string) => string;
}): DerivedSearchSnapshot {
  const canReplace = !readOnly && Boolean(replaceTarget || onCommitTitle);
  const replaceOpen = canReplace && replaceOpenFlag;
  const active = open && query.length > 0;
  const matches = active ? findPageMatches(title, doc, query, resolveMentionTitle) : emptyMatches;
  const activeIndex = clampMatchIndex(rawIndex, matches.length);
  const activeMatch = matches.at(activeIndex);
  const titleMatches = matches.filter((match): match is TitleSearchMatch => match.kind === "title");
  const replaceableBodyMatches = matches.filter(
    (match): match is BodySearchMatch => match.kind === "body" && match.replaceable,
  );
  const canReplaceCurrent =
    canReplace &&
    Boolean(
      activeMatch &&
      (activeMatch.kind === "title"
        ? Boolean(onCommitTitle)
        : activeMatch.replaceable && Boolean(replaceTarget)),
    );
  const canReplaceAll =
    canReplace &&
    ((Boolean(onCommitTitle) && titleMatches.length > 0) ||
      (Boolean(replaceTarget) && replaceableBodyMatches.length > 0));
  return {
    canReplace,
    replaceOpen,
    matches,
    activeIndex,
    activeMatch,
    titleMatches,
    replaceableBodyMatches,
    canReplaceCurrent,
    canReplaceAll,
  };
}

export function executeReplaceCurrent({
  derived,
  title,
  replacement,
  onCommitTitle,
  replaceTarget,
}: {
  derived: DerivedSearchSnapshot;
  title: string;
  replacement: string;
  onCommitTitle?: (title: string) => void;
  replaceTarget: EditorReplaceTarget | null;
}): boolean {
  if (!derived.canReplaceCurrent || !derived.activeMatch) return false;
  if (derived.activeMatch.kind === "title" && onCommitTitle) {
    onCommitTitle(applyTitleReplace(title, [derived.activeMatch], replacement));
    return true;
  }
  if (derived.activeMatch.kind === "body" && derived.activeMatch.replaceable && replaceTarget) {
    return replaceTarget.replaceRange(
      derived.activeMatch.from,
      derived.activeMatch.to,
      replacement,
    );
  }
  return false;
}

export function executeReplaceAll({
  derived,
  title,
  replacement,
  onCommitTitle,
  replaceTarget,
}: {
  derived: DerivedSearchSnapshot;
  title: string;
  replacement: string;
  onCommitTitle?: (title: string) => void;
  replaceTarget: EditorReplaceTarget | null;
}): number {
  if (!derived.canReplaceAll) return 0;
  let count = 0;
  if (replaceTarget && derived.replaceableBodyMatches.length > 0) {
    count += replaceTarget.replaceAllRanges(derived.replaceableBodyMatches, replacement);
  }
  if (onCommitTitle && derived.titleMatches.length > 0) {
    onCommitTitle(applyTitleReplace(title, derived.titleMatches, replacement));
    count += derived.titleMatches.length;
  }
  return count;
}
