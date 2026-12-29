import { isScalar, isSeq, parseDocument } from "yaml";
import { type Item, createItem } from "@veylo/core";
import { isRecord } from "@veylo/shared";

export function readFrontmatter(item: Item, text: string): string {
  const match = /^---[ \t]*\r?\n([\s\S]*?)^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(text);
  if (!match || match.index !== 0) return text;
  // Read scalar nodes only. Never materialize aliases or arbitrary YAML objects.
  const doc = parseDocument(match[1], { schema: "failsafe", resolveKnownTags: false });
  const tags = doc.get("tags", true);
  if (doc.errors.length || !tags) return text;
  const values = isSeq(tags) ? tags.items : [tags];
  const names = new Set<string>();
  for (const entry of values) {
    if (!isScalar(entry) || typeof entry.value !== "string") return text;
    const name = entry.value.trim().replace(/^#/, "");
    if (name) names.add(name);
  }
  item.tags = [...names];
  return text.slice(match[0].length);
}

export function folderPages(paths: string[], parents: Map<string, string>): Item[] {
  const folders: Item[] = [];
  for (const path of paths) {
    let parent: string | null = null;
    let directory = "";
    for (const part of path.split("/").slice(0, -1)) {
      directory = directory ? directory + "/" + part : part;
      const existing = parents.get(directory);
      if (existing) {
        parent = existing;
        continue;
      }
      if (paths.length + folders.length >= 1000) {
        throw new Error("ページは1回に1000件まで取り込めます");
      }
      const folder = createItem(parent);
      folder.title = part.slice(0, 300);
      parents.set(directory, folder.id);
      folders.push(folder);
      parent = folder.id;
    }
  }
  return folders;
}

export function wikiIndex(files: Map<string, Uint8Array>): Map<string, string | null> {
  const index = new Map<string, string | null>();
  for (const path of files.keys()) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const unwrapped = path.slice(path.indexOf("/") + 1);
    const keys = [name, unwrapped].flatMap((key) => [key, key.replace(/\.(md|markdown)$/i, "")]);
    for (const key of new Set(keys)) {
      index.set(key, index.has(key) ? null : path);
    }
  }
  return index;
}

type ResolveWiki = (target: string, embed: boolean) => { url: string; name?: string } | undefined;

export function rewriteWikiText(node: Record<string, unknown>, resolve: ResolveWiki): unknown {
  if (typeof node.text !== "string" || (isRecord(node.styles) && node.styles.code)) return node;
  const parts: unknown[] = [];
  let start = 0;
  for (const match of node.text.matchAll(/!?\[\[([^[\]\r\n]+)\]\]/g)) {
    const [destination, alias = ""] = match[1].split("|");
    const target = destination.split("#")[0].trim();
    const link = resolve(target, false);
    if (!link) continue;
    if (match.index > start) parts.push({ ...node, text: node.text.slice(start, match.index) });
    parts.push({
      type: "link",
      href: link.url,
      content: [{ ...node, text: alias.trim() || destination }],
    });
    start = match.index + match[0].length;
  }
  if (!start) return node;
  if (start < node.text.length) parts.push({ ...node, text: node.text.slice(start) });
  return parts;
}

export function wikiEmbed(node: Record<string, unknown>, resolve: ResolveWiki) {
  if (node.type !== "paragraph" || !Array.isArray(node.content) || node.content.length !== 1) {
    return;
  }
  const inline: unknown = node.content[0];
  if (
    !isRecord(inline) ||
    typeof inline.text !== "string" ||
    (isRecord(inline.styles) && inline.styles.code)
  ) {
    return;
  }
  const match = /^!\[\[([^|#\]]+)(?:[|#][^\]]*)?\]\]$/.exec(inline.text);
  const asset = match && resolve(match[1].trim(), true);
  if (!asset || !asset.name) return;
  return {
    id: node.id,
    type: /\.(png|gif|jpe?g|webp)$/i.test(asset.name) ? "image" : "file",
    props: asset,
  };
}
