import * as v from "valibot";
import type { Item } from "@veylo/core";
import { recordSchema, requireValue } from "@veylo/shared";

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
  files: Map<string, Uint8Array>;
  pages: Map<string, Item>;
  ids: Map<string, string>;
  attachments: Map<string, { reference: string; bytes: Uint8Array }>;
  warnings: Set<string>;
}
export function importLinkResolver(
  path: string,
  pageId: string,
  context: ImportLinks,
): ResolveImportLink {
  const { files, pages, ids, attachments, warnings } = context;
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
    if (url.startsWith("#")) return { url: `#page=${pageId}` };
    const { target, decoded } = decodePathTarget(url);
    const candidates = [relativePath(path, decoded), relativePath(path, target)];
    const found = candidates.find((p) => p !== undefined && files.has(p));
    if (found === undefined) {
      warnings.add(`参照先が見つかりません: ${url.slice(0, 180)}`);
      return;
    }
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
  return resolve;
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
export function importContentRewriter(resolve: ResolveImportLink) {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return (value as unknown[]).flatMap((entry) => {
        const next = rewrite(entry);
        return typeof entry === "object" &&
          entry !== null &&
          "type" in entry &&
          entry.type === "link" &&
          Array.isArray(next)
          ? (next as unknown[])
          : [next];
      });
    }
    if (typeof value !== "object" || value === null) return value;
    const node = v.parse(recordSchema, value);
    if (node.type === "link" && typeof node.href === "string") {
      const resolved = resolve(node.href, false);
      return resolved ? { ...node, href: resolved.url } : node.content;
    }
    if (typeof node.type === "string" && ["image", "video", "audio", "file"].includes(node.type)) {
      return rewriteMedia(node, resolve);
    }
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, rewrite(child)]));
  };
  return rewrite;
}
