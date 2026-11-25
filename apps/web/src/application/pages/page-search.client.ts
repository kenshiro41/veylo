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
      if ((node.type === "file" || props.showPreview === false) && typeof props.name === "string")
        text.push(props.name);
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

export function matchesPageSearch(item: Item, search: string): boolean {
  return (
    !search ||
    `${item.title} ${item.tags.join(" ")} ${item.blocks.map(searchableText).join("\n")}`
      .toLowerCase()
      .includes(search)
  );
}
