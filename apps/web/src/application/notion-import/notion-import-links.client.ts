import * as v from "valibot";
import type { Item } from "@veylo/core";
import { recordSchema, requireValue } from "@veylo/shared";
import { rewriteWikiText, wikiEmbed } from "./markdown-vault";

export const sourceId = (path: string) =>
  path
    .match(/([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\.[^/.]+)?$/i)?.[1]
    .replaceAll("-", "")
    .toLowerCase();

function decodePathTarget(url: string) {
  const target = url.split(/[?#]/)[0];
  try {
    return { target, decoded: decodeURIComponent(target) };
  } catch {
    return { target, decoded: target };
  }
}

function relativePath(source: string, target: string) {
  const parts = source.split("/").slice(0, -1);
  for (const part of target.normalize("NFC").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

interface ResolvedImportLink {
  url: string;
  name?: string;
}
type ResolveImportLink = (url: string, media: boolean) => ResolvedImportLink | undefined;
interface ImportLinks {
  wiki: Map<string, string | null>;
  files: Map<string, Uint8Array>;
  pages: Map<string, Item>;
  ids: Map<string, string>;
  attachments: Map<string, { reference: string; bytes: Uint8Array }>;
  warnings: Set<string>;
}
function resolveHashTarget(
  url: string,
  pageId: string,
  context: {
    importedIds: ReadonlySet<string>;
    ids: ReadonlyMap<string, string>;
    warnings: Set<string>;
  },
): ResolvedImportLink | undefined {
  const hashPage = /^#page=([0-9a-f-]{36})$/i.exec(url);
  if (!hashPage) return { url: `#page=${pageId}` };
  const lower = hashPage[1].toLowerCase();
  if (context.importedIds.has(lower)) return { url: `#page=${lower}` };
  const mapped = context.ids.get(lower.replaceAll("-", ""));
  if (mapped) return { url: `#page=${mapped}` };
  context.warnings.add(`参照先が見つかりません: ${url.slice(0, 180)}`);
}

export function importLinkResolver(path: string, pageId: string, context: ImportLinks) {
  const { files, pages, ids, attachments, warnings } = context;
  const importedIds = new Set([...pages.values()].map((entry) => entry.id.toLowerCase()));
  const externalLink = (url: string, media: boolean) => {
    if (/^https?:/i.test(url)) {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        warnings.add("安全でないリンクを除去しました。");
        return { handled: true as const, url: undefined };
      }
      const notion =
        /(^|\.)notion\.(so|site|com)$/i.test(parsed.hostname) && sourceId(parsed.pathname);
      if (notion && ids.has(notion)) {
        return { handled: true as const, url: `#page=${ids.get(notion)}` };
      }
      if (media) warnings.add("外部の画像・動画は自動取得せず、リンクとして取り込みました。");
      return { handled: true as const, url };
    }
    if (/^(mailto|tel):/i.test(url) && !media) return { handled: true as const, url };
    if (/^[a-z][a-z0-9+.-]*:|^[\\/]/i.test(url)) {
      warnings.add("安全でないリンクを除去しました。");
      return { handled: true as const, url: undefined };
    }
    return { handled: false as const, url: undefined };
  };
  const resolve: ResolveImportLink = (url, media) => {
    const external = externalLink(url, media);
    if (external.handled) return external.url ? { url: external.url } : undefined;
    if (url.startsWith("#")) {
      return resolveHashTarget(url, pageId, { importedIds, ids, warnings });
    }
    const { target, decoded } = decodePathTarget(url);
    const candidates = [relativePath(path, decoded), relativePath(path, target)];
    const found = candidates.find((p) => p !== undefined && files.has(p));
    if (found === undefined) {
      warnings.add(`参照先が見つかりません: ${url.slice(0, 180)}`);
      return;
    }
    return local(found, media);
  };
  const local = (found: string, media: boolean) => {
    const page = pages.get(found);
    if (page) return { url: `#page=${page.id}` };
    let asset = attachments.get(found);
    if (!asset) {
      asset = { reference: crypto.randomUUID(), bytes: requireValue(files.get(found)) };
      attachments.set(found, asset);
    }
    return {
      url: media ? `veylo-file:${asset.reference}` : `#file=${asset.reference}`,
      name: requireValue(found.split("/").at(-1)),
    };
  };
  const wiki = (target: string, embed: boolean) => {
    if (!target) return { url: `#page=${pageId}` };
    const key = target.normalize("NFC");
    const candidates = [relativePath(path, key), relativePath("", key)];
    const indexed = context.wiki.get(key);
    for (const candidate of candidates) {
      if (!candidate) continue;
      for (const found of [candidate, candidate + ".md", candidate + ".markdown"]) {
        if (files.has(found)) return local(found, embed);
      }
    }
    if (indexed) return local(indexed, embed);
    warnings.add(`参照先が見つかりません: ${key.slice(0, 180)}`);
  };
  return { resolve, wiki };
}
function mediaName(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}
function rewriteMedia(node: Record<string, unknown>, resolve: ResolveImportLink) {
  const props = v.parse(recordSchema, node.props);
  const original = typeof props.url === "string" ? props.url : "";
  const resolved = resolve(original, true);
  const url = resolved?.url;
  if (!url?.startsWith("veylo-file:") || !resolved?.name) {
    return {
      type: "paragraph",
      content: url
        ? [
            {
              type: "link",
              href: url,
              content: [{ type: "text", text: mediaName(props.name, "添付ファイル"), styles: {} }],
            },
          ]
        : [
            {
              type: "text",
              text: mediaName(props.name, "参照先が見つからない添付ファイル"),
              styles: {},
            },
          ],
    };
  }
  const name = resolved.name;
  return {
    ...node,
    type: /\.(svg|html?)$/i.test(name) ? "file" : node.type,
    props: { ...props, url, name },
  };
}
function rewritePageMention(node: Record<string, unknown>, resolve: ResolveImportLink): unknown {
  const props = v.parse(recordSchema, node.props);
  const rawPageId = typeof props.pageId === "string" ? props.pageId : "";
  const resolved = rawPageId ? resolve(`#page=${rawPageId}`, false) : undefined;
  const matched = resolved?.url ? /^#page=([0-9a-f-]{36})$/i.exec(resolved.url) : null;
  const fallbackText =
    typeof props.fallbackTitle === "string" && props.fallbackTitle.trim()
      ? props.fallbackTitle
      : "ページ";
  if (!matched) return [{ type: "text", text: fallbackText, styles: {} }];
  return { ...node, props: { ...props, pageId: matched[1], fallbackTitle: fallbackText } };
}

function shouldFlattenRewrittenInline(entry: unknown, next: unknown): next is unknown[] {
  return (
    typeof entry === "object" &&
    entry !== null &&
    "type" in entry &&
    (entry.type === "text" || entry.type === "link" || entry.type === "pageMention") &&
    Array.isArray(next)
  );
}

export function importContentRewriter(
  { resolve, wiki }: ReturnType<typeof importLinkResolver>,
  markdown = true,
) {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return (value as unknown[]).flatMap((entry) => {
        const next = rewrite(entry);
        return shouldFlattenRewrittenInline(entry, next) ? next : [next];
      });
    }
    if (typeof value !== "object" || value === null) return value;
    const node = v.parse(recordSchema, value);
    if (node.type === "codeBlock") return { ...node, children: rewrite(node.children) };
    if (markdown && node.type === "text") return rewriteWikiText(node, wiki);
    const embed = markdown && wikiEmbed(node, wiki);
    if (embed) return { ...embed, children: rewrite(node.children) };
    if (node.type === "link" && typeof node.href === "string") {
      const resolved = resolve(node.href, false);
      return resolved ? { ...node, href: resolved.url } : node.content;
    }
    if (node.type === "pageMention" && typeof node.props === "object" && node.props !== null) {
      return rewritePageMention(node, resolve);
    }
    if (typeof node.type === "string" && ["image", "video", "audio", "file"].includes(node.type)) {
      return rewriteMedia(node, resolve);
    }
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, rewrite(child)]));
  };
  return rewrite;
}
