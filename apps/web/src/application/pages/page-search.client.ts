import { type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";

function isAttachmentType(type: unknown) {
  return type === "file" || type === "image" || type === "video" || type === "audio";
}
function attachmentText(node: Record<string, unknown>): string[] {
  if (!isAttachmentType(node.type) || !isRecord(node.props)) return [];
  const { props } = node;
  if (typeof props.url !== "string" || !props.url) return [];
  const text: string[] = [];
  if (node.type === "file" && typeof props.name === "string") text.push(props.name);
  if (node.type === "image" && typeof props.alt === "string" && props.alt) text.push(props.alt);
  if (typeof props.caption === "string") text.push(props.caption);
  return text;
}
type TitleLookup = Pick<ReadonlyMap<string, string>, "get">;

function pageMentionText(node: Record<string, unknown>, pageTitles?: TitleLookup): string {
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

function searchableText(value: unknown, pageTitles?: TitleLookup): string {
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

function pageSearchText(item: Item, pageTitles?: TitleLookup): string {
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

function sameMentionTitles(
  mentions?: ReadonlyMap<string, string | undefined>,
  titles?: ReadonlyMap<string, string>,
) {
  if (!mentions) return true;
  for (const [id, title] of mentions) {
    if (titles?.get(id) !== title) return false;
  }
  return true;
}

/**
 * Unlocked-memory search text cache keyed by item id and validated by `Item` object identity.
 * Any edit, sync update, or body hydration replaces the `Item` reference and invalidates that entry.
 */
export class PageSearchIndex {
  private entries = new Map<
    string,
    { item: Item; mentions?: Map<string, string | undefined>; text: string }
  >();

  get size(): number {
    return this.entries.size;
  }

  matches(item: Item, search: string, pageTitles?: ReadonlyMap<string, string>): boolean {
    if (!search) return true;
    const cached = this.entries.get(item.id);
    if (cached && cached.item === item && sameMentionTitles(cached.mentions, pageTitles)) {
      return cached.text.includes(search);
    }
    let mentions: Map<string, string | undefined> | undefined;
    const text = pageSearchText(item, {
      get(id) {
        const title = pageTitles?.get(id);
        mentions ??= new Map();
        mentions.set(id, title);
        return title;
      },
    });
    this.entries.set(item.id, { item, mentions, text });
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
