import { type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";

function isAttachmentType(type: unknown) {
  return type === "file" || type === "image" || type === "video" || type === "audio";
}
function attachmentText(node: Record<string, unknown>): string[] {
  const text: string[] = [];
  if (isAttachmentType(node.type) && isRecord(node.props)) {
    const props = node.props;
    if (typeof props.url === "string" && props.url) {
      if (node.type === "file" && typeof props.name === "string") {
        text.push(props.name);
      }
      if (typeof props.caption === "string") text.push(props.caption);
    }
  }
  return text;
}
function pageMentionText(
  node: Record<string, unknown>,
  pageTitles?: ReadonlyMap<string, string>,
): string {
  if (node.type !== "pageMention" || !isRecord(node.props)) return "";
  const pageId = typeof node.props.pageId === "string" ? node.props.pageId : "";
  const liveTitle = pageId && pageTitles ? pageTitles.get(pageId) : undefined;
  if (liveTitle !== undefined) return liveTitle;
  return typeof node.props.fallbackTitle === "string" ? node.props.fallbackTitle : "";
}

function mathLatexText(node: Record<string, unknown>): string {
  if ((node.type !== "math" && node.type !== "inlineMath") || !isRecord(node.props)) return "";
  return typeof node.props.latex === "string" ? node.props.latex : "";
}

function searchableText(value: unknown, pageTitles?: ReadonlyMap<string, string>): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((entry) => searchableText(entry, pageTitles)).join("");
  if (!isRecord(value)) return "";
  const node = value;
  if (typeof node.text === "string") return node.text;
  const mention = pageMentionText(node, pageTitles);
  if (mention) return mention;
  const mathText = mathLatexText(node);
  if (mathText) return mathText;
  if (Array.isArray(node.rows)) {
    return node.rows.map((entry) => searchableText(entry, pageTitles)).join("\n");
  }
  if (Array.isArray(node.cells)) {
    return node.cells.map((entry) => searchableText(entry, pageTitles)).join("\t");
  }
  const text = [searchableText(node.content, pageTitles)];
  text.push(...attachmentText(node));
  if (Array.isArray(node.children)) {
    text.push(...node.children.map((entry) => searchableText(entry, pageTitles)));
  }
  return text.join("\n");
}

function pageSearchText(item: Item, pageTitles?: ReadonlyMap<string, string>): string {
  return `${item.title} ${item.tags.join(" ")} ${item.blocks.map((block) => searchableText(block, pageTitles)).join("\n")}`.toLowerCase();
}

export function matchesPageSearch(
  item: Item,
  search: string,
  pageTitles?: ReadonlyMap<string, string>,
): boolean {
  return !search || pageSearchText(item, pageTitles).includes(search);
}

const pageTitlesCache = new WeakMap<readonly Item[], Map<string, string>>();

export function buildPageTitleLookup(items: readonly Item[]): ReadonlyMap<string, string> {
  const cached = pageTitlesCache.get(items);
  if (cached) return cached;
  const titles = new Map<string, string>();
  for (const entry of items) titles.set(entry.id, entry.title);
  pageTitlesCache.set(items, titles);
  return titles;
}

/**
 * Unlocked-memory search text cache keyed by item id and validated by `Item` object identity.
 * Any edit, sync update, or body hydration replaces the `Item` reference and invalidates that entry.
 */
export class PageSearchIndex {
  private entries = new Map<
    string,
    { item: Item; titlesRef: ReadonlyMap<string, string> | undefined; text: string }
  >();

  get size(): number {
    return this.entries.size;
  }

  matches(item: Item, search: string, pageTitles?: ReadonlyMap<string, string>): boolean {
    if (!search) return true;
    const cached = this.entries.get(item.id);
    if (cached && cached.item === item && cached.titlesRef === pageTitles) {
      return cached.text.includes(search);
    }
    const text = pageSearchText(item, pageTitles);
    this.entries.set(item.id, { item, titlesRef: pageTitles, text });
    return text.includes(search);
  }

  delete(id: string): void {
    this.entries.delete(id);
  }

  prune(validIds: ReadonlyMap<string, unknown> | ReadonlySet<string>): void {
    for (const id of this.entries.keys()) {
      if (!validIds.has(id)) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
