import * as v from "valibot";
import { orderedPages, type Item } from "@veylo/core";
import { idSchema, isRecord } from "@veylo/shared";

export const PAGE_MENTION_TYPE = "pageMention" as const;
export const DEFAULT_PAGE_ICON = "📄";
export const UNTITLED_PAGE_LABEL = "無題のページ";
export const MISSING_PAGE_MENTION_LABEL = "削除または権限外のページ";

const INTERNAL_PAGE_HASH = /^#page=([0-9a-f-]{36})$/i;
const WORKSPACE_PAGE_PATH = /^\/([^/]+)\/pages\/([^/]+)\/?$/;
const CODE_MARK_TYPES = new Set(["code"]);

export type PageMentionDisplay = {
  pageId: string;
  validId: boolean;
  found: boolean;
  title: string;
  icon: string;
  href: string | null;
};

export function isValidPageId(value: unknown): value is string {
  return typeof value === "string" && v.safeParse(idSchema, value).success;
}

export function normalizePageMentionTitle(title: unknown, fallback = UNTITLED_PAGE_LABEL): string {
  if (typeof title !== "string") return fallback;
  return title.trim() ? title : fallback;
}

/** Resolve live or fallback display state for a `pageMention` inline node. */
export function resolvePageMentionDisplay(
  props: { pageId?: unknown; fallbackTitle?: unknown },
  items: readonly Pick<Item, "id" | "title" | "icon">[],
): PageMentionDisplay {
  const rawId = typeof props.pageId === "string" ? props.pageId : "";
  const validId = isValidPageId(rawId);
  if (validId) {
    const matched = items.find((item) => item.id === rawId);
    if (matched) {
      return {
        pageId: rawId,
        validId: true,
        found: true,
        title: normalizePageMentionTitle(matched.title),
        icon: matched.icon || DEFAULT_PAGE_ICON,
        href: `#page=${rawId}`,
      };
    }
  }
  const fallback = normalizePageMentionTitle(props.fallbackTitle, MISSING_PAGE_MENTION_LABEL);
  return {
    pageId: rawId,
    validId,
    found: false,
    title: fallback,
    icon: DEFAULT_PAGE_ICON,
    href: validId ? `#page=${rawId}` : null,
  };
}

function matchWorkspaceRoutePath(
  pathname: string,
  currentWorkspaceId: string | null | undefined,
): string | null {
  const match = WORKSPACE_PAGE_PATH.exec(pathname);
  if (!match || !isValidPageId(match[1]) || !isValidPageId(match[2])) return null;
  if (currentWorkspaceId && match[1] !== currentWorkspaceId) return null;
  return match[2].toLowerCase();
}

function matchHashTarget(hash: string): string | null {
  const match = INTERNAL_PAGE_HASH.exec(hash);
  return match && isValidPageId(match[1]) ? match[1].toLowerCase() : null;
}

function parseUrlTarget(
  trimmed: string,
  baseUrl: string,
  currentWorkspaceId: string | null | undefined,
): string | null {
  try {
    const base = new URL(baseUrl);
    const parsed = new URL(trimmed, base);
    const isHttp = parsed.protocol === "http:" || parsed.protocol === "https:";
    if (!isHttp || parsed.origin !== base.origin) return null;
    if (!parsed.hash) return matchWorkspaceRoutePath(parsed.pathname, currentWorkspaceId);
    if (parsed.pathname !== base.pathname && parsed.pathname !== "/") return null;
    return matchHashTarget(parsed.hash);
  } catch {
    return null;
  }
}

/** Extract an internal page UUID from `#page=<uuid>` or `/<wsId>/pages/<pageId>` (current workspace only). */
export function parseInternalPageTarget(
  rawHref: string,
  options?: { currentWorkspaceId?: string | null; baseUrl?: string },
): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed) return null;
  const directHash = matchHashTarget(trimmed);
  if (directHash) return directHash;
  const directPath = matchWorkspaceRoutePath(trimmed, options?.currentWorkspaceId);
  if (directPath) return directPath;
  if (!options?.baseUrl) return null;
  return parseUrlTarget(trimmed, options.baseUrl, options.currentWorkspaceId);
}

function recordNodeTarget(
  node: Record<string, unknown>,
  currentWorkspaceId: string | null | undefined,
  baseUrl: string | undefined,
  targets: Set<string>,
): boolean {
  if (node.type === PAGE_MENTION_TYPE && isRecord(node.props)) {
    if (isValidPageId(node.props.pageId)) targets.add(node.props.pageId.toLowerCase());
    return true;
  }
  if (node.type === "link" && typeof node.href === "string") {
    const targetId = parseInternalPageTarget(node.href, { currentWorkspaceId, baseUrl });
    if (targetId) targets.add(targetId);
  }
  return false;
}

function collectOutgoingFromValue(
  value: unknown,
  currentWorkspaceId: string | null | undefined,
  baseUrl: string | undefined,
  targets: Set<string>,
): void {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectOutgoingFromValue(entry, currentWorkspaceId, baseUrl, targets);
    }
    return;
  }
  if (!isRecord(value)) return;
  if (recordNodeTarget(value, currentWorkspaceId, baseUrl, targets)) return;
  for (const field of [value.content, value.rows, value.cells, value.children]) {
    if (field) collectOutgoingFromValue(field, currentWorkspaceId, baseUrl, targets);
  }
}

/** Extract unique outgoing internal page IDs referenced by `pageMention` or internal page links. */
export function extractOutgoingPageIds(
  blocks: readonly unknown[],
  options?: { currentWorkspaceId?: string | null; baseUrl?: string },
): Set<string> {
  const targets = new Set<string>();
  collectOutgoingFromValue(blocks, options?.currentWorkspaceId, options?.baseUrl, targets);
  return targets;
}

export type BacklinkEntry = {
  item: Item;
  title: string;
  icon: string;
  path: string;
};

export type BacklinksSummary = {
  entries: BacklinkEntry[];
  uncachedCount: number;
};

export function formatAncestorPath(
  item: Pick<Item, "id" | "parentId">,
  pageById: ReadonlyMap<string, Pick<Item, "id" | "title" | "parentId">>,
): string {
  const names: string[] = [];
  const visited = new Set<string>([item.id]);
  let parentId = item.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = pageById.get(parentId);
    if (!parent) break;
    names.push(parent.title.trim() ? parent.title : "無題");
    parentId = parent.parentId;
  }
  return names.toReversed().join(" / ");
}

const backlinkPages = new WeakMap<
  readonly Item[],
  { ordered: Item[]; pageById: Map<string, Item> }
>();

function buildBacklinksFromLookup(
  items: readonly Item[],
  uncachedIds: ReadonlySet<string>,
  targetPageId: string,
  hasTarget: (item: Item) => boolean,
): BacklinksSummary {
  let pages = backlinkPages.get(items);
  if (!pages) {
    const ordered = orderedPages([...items]);
    pages = { ordered, pageById: new Map(ordered.map((item) => [item.id, item])) };
    backlinkPages.set(items, pages);
  }
  const { ordered, pageById } = pages;
  let uncachedCount = 0;
  const entries: BacklinkEntry[] = [];
  for (const item of ordered) {
    if (item.id === targetPageId) continue;
    if (uncachedIds.has(item.id)) {
      uncachedCount++;
      continue;
    }
    if (!hasTarget(item)) continue;
    entries.push({
      item,
      title: normalizePageMentionTitle(item.title),
      icon: item.icon || DEFAULT_PAGE_ICON,
      path: formatAncestorPath(item, pageById),
    });
  }
  return { entries, uncachedCount };
}

/**
 * Derive backlinks pointing to `targetPageId` purely from authorized, already-decrypted local items.
 * Never triggers decryption or network fetches for uncached bodies; reports `uncachedCount` honestly.
 */
export function derivePageBacklinks(input: {
  items: readonly Item[];
  uncachedIds: ReadonlySet<string>;
  targetPageId: string;
  currentWorkspaceId?: string | null;
  baseUrl?: string;
}): BacklinksSummary {
  const { items, uncachedIds, targetPageId, currentWorkspaceId, baseUrl } = input;
  const normalizedTarget = targetPageId.toLowerCase();
  return buildBacklinksFromLookup(items, uncachedIds, targetPageId, (item) =>
    extractOutgoingPageIds(item.blocks, { currentWorkspaceId, baseUrl }).has(normalizedTarget),
  );
}

/**
 * Guard `@` trigger so email addresses (`user@example.com`), mid-ASCII-token `@` (`foo@bar`),
 * inline code marks, and active link marks do not open the mention menu unexpectedly.
 */
export function canTriggerMentionAtSelection(context: {
  inCodeBlock: boolean;
  activeMarkNames: readonly string[];
  charBefore: string;
}): boolean {
  if (context.inCodeBlock) return false;
  for (const mark of context.activeMarkNames) {
    if (CODE_MARK_TYPES.has(mark) || mark === "link") return false;
  }
  if (!context.charBefore) return true;
  return !/[A-Za-z0-9._%+-]$/.test(context.charBefore);
}

type BacklinkInput = {
  items: readonly Item[];
  uncachedIds: ReadonlySet<string>;
  targetPageId: string;
  currentWorkspaceId: string | null;
  baseUrl?: string;
};

/**
 * Unlocked-memory outgoing link cache keyed by item ID and validated by `Item` object identity.
 * Cleared on lock, workspace switch, and account switch alongside `PageSearchIndex`.
 */
export class PageBacklinkIndex {
  private entries = new Map<
    string,
    { item: Item; workspaceId: string | null; baseUrl?: string; outgoing: Set<string> }
  >();

  get size(): number {
    return this.entries.size;
  }

  outgoing(item: Item, workspaceId: string | null, baseUrl?: string): ReadonlySet<string> {
    const cached = this.entries.get(item.id);
    if (
      cached &&
      cached.item === item &&
      cached.workspaceId === workspaceId &&
      cached.baseUrl === baseUrl
    ) {
      return cached.outgoing;
    }
    const outgoing = extractOutgoingPageIds(item.blocks, {
      currentWorkspaceId: workspaceId,
      baseUrl,
    });
    this.entries.set(item.id, { item, workspaceId, baseUrl, outgoing });
    return outgoing;
  }

  private last?: BacklinkInput & { summary: BacklinksSummary };

  derive(input: BacklinkInput): BacklinksSummary {
    const { items, uncachedIds, targetPageId, currentWorkspaceId, baseUrl } = input;
    const last = this.last;
    if (
      last &&
      last.items === items &&
      last.uncachedIds === uncachedIds &&
      last.targetPageId === targetPageId &&
      last.currentWorkspaceId === currentWorkspaceId &&
      last.baseUrl === baseUrl
    ) {
      return last.summary;
    }
    const normalizedTarget = targetPageId.toLowerCase();
    const summary = buildBacklinksFromLookup(items, uncachedIds, targetPageId, (item) =>
      this.outgoing(item, currentWorkspaceId, baseUrl).has(normalizedTarget),
    );
    this.last = { ...input, summary };
    return summary;
  }

  delete(id: string): void {
    this.last = undefined;
    this.entries.delete(id);
  }

  prune(validIds: ReadonlyMap<string, unknown> | ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!validIds.has(id)) this.delete(id);
    }
  }

  clear(): void {
    this.last = undefined;
    this.entries.clear();
  }
}
