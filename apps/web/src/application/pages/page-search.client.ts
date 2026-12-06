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
      if ((node.type === "file" || props.showPreview === false) && typeof props.name === "string") {
        text.push(props.name);
      }
      if (typeof props.caption === "string") text.push(props.caption);
    }
  }
  return text;
}
function searchableText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(searchableText).join("");
  if (!isRecord(value)) return "";
  const node = value;
  if (typeof node.text === "string") return node.text;
  if (Array.isArray(node.rows)) return node.rows.map(searchableText).join("\n");
  if (Array.isArray(node.cells)) return node.cells.map(searchableText).join("\t");
  const text = [searchableText(node.content)];
  text.push(...attachmentText(node));
  if (Array.isArray(node.children)) text.push(...node.children.map(searchableText));
  return text.join("\n");
}

function pageSearchText(item: Item): string {
  return `${item.title} ${item.tags.join(" ")} ${item.blocks.map(searchableText).join("\n")}`.toLowerCase();
}

export function matchesPageSearch(item: Item, search: string): boolean {
  return !search || pageSearchText(item).includes(search);
}

/**
 * Unlocked-memory search text cache keyed by item id and validated by `Item` object identity.
 * Any edit, sync update, or body hydration replaces the `Item` reference and invalidates that entry.
 */
export class PageSearchIndex {
  private entries = new Map<string, { item: Item; text: string }>();

  get size(): number {
    return this.entries.size;
  }

  matches(item: Item, search: string): boolean {
    if (!search) return true;
    const cached = this.entries.get(item.id);
    if (cached && cached.item === item) return cached.text.includes(search);
    const text = pageSearchText(item);
    this.entries.set(item.id, { item, text });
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
