import { isVeyloFileUrl, sanitizeDownloadName } from "@/application/attachments/attachment-file";
import { type Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";
import { parseInternalPageTarget, resolvePageMentionDisplay } from "./page-links-model";
import { stripUnapprovedSuggestionsFromBlocks } from "./page-suggestions";

function string(value: unknown) {
  return typeof value === "string" ? value : "";
}

function literal(value: string) {
  return value.replace(/[\\`*_{}[\]()<>#+!|~&=-]/gu, "\\$&").replace(/\r\n?|\n/gu, "<br>");
}

function safeName(value: string) {
  const name = sanitizeDownloadName(value.normalize("NFC")).replace(/[^\p{L}\p{N}._-]/gu, "_");
  const base = Array.from(name).slice(0, 44).join("").replace(/\.+$/u, "") || "page";
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./iu.test(base) ? "_" + base : base;
}

function codeBlock(content: unknown, language: string) {
  const code = Array.isArray(content)
    ? content.map((part) => (isRecord(part) ? string(part.text) : string(part))).join("")
    : string(content);
  let length = 3;
  for (const match of code.matchAll(/`+/gu)) length = Math.max(length, match[0].length + 1);
  const fence = "`".repeat(length);
  return fence + (/^[\w+-]+$/u.test(language) ? language : "") + "\n" + code + "\n" + fence;
}

function table(content: unknown, inline: (value: unknown) => string) {
  if (!isRecord(content) || !Array.isArray(content.rows)) throw new Error("表を変換できません");
  const rows = content.rows.map((row: unknown) => {
    if (!isRecord(row) || !Array.isArray(row.cells)) throw new Error("表を変換できません");
    return row.cells.map((cell: unknown) => inline(isRecord(cell) ? cell.content : cell));
  });
  const lines = rows.map((cells) => "| " + cells.join(" | ") + " |");
  if (rows[0]) lines.splice(1, 0, "| " + rows[0].map(() => "---").join(" | ") + " |");
  return lines.join("\n");
}

function prefix(type: string, props: Record<string, unknown>) {
  switch (type) {
    case "heading":
      return "#".repeat([1, 2, 3, 4, 5, 6].find((n) => n === props.level) ?? 1) + " ";
    case "bulletListItem":
    case "toggleListItem":
      return "- ";
    case "numberedListItem":
      return "1. ";
    case "checkListItem":
      return props.checked ? "- [x] " : "- [ ] ";
    case "quote":
    case "callout":
      return "> ";
    case "divider":
      return "---";
    default:
      return "";
  }
}

function attachmentPaths(files: Map<string, string>, source: string) {
  return function attachment(url: string, name: string) {
    const ref = url.replace(/^#file=/u, "veylo-file:");
    if (!isVeyloFileUrl(ref)) {
      if (ref.startsWith("veylo-file:")) throw new Error("添付参照が不正です");
      return;
    }
    const id = ref.slice("veylo-file:".length);
    const existing = files.get(id);
    if (existing) return relativePath(source, existing);
    if (files.size >= 256) throw new RangeError();
    const base = safeName(name);
    const suffix = /\.(?:png|jpe?g|gif|webp|pdf|mp[34]|wav|mov|webm|txt)$/iu.test(base)
      ? ""
      : ".bin";
    const path = "assets/" + (files.size + 1) + "-" + base + suffix;
    files.set(id, path);
    return relativePath(source, path);
  };
}

export function markdownName(page: Item) {
  return safeName(page.title || "無題のページ") + "-" + page.id;
}

function relativePath(from: string, to: string) {
  const directory = from.split("/").slice(0, -1);
  const target = to.split("/");
  let common = 0;
  while (common < directory.length && directory[common] === target[common]) common++;
  return "../".repeat(directory.length - common) + target.slice(common).join("/");
}

function pageReference(
  href: string,
  vaultId: string,
  source: string,
  paths?: ReadonlyMap<string, string>,
) {
  const target = parseInternalPageTarget(href, {
    currentWorkspaceId: vaultId,
    baseUrl: paths && typeof location !== "undefined" ? location.href : undefined,
  });
  if (!target) return;
  const destination = paths?.get(target);
  return destination ? relativePath(source, destination) : "#page=" + target;
}

function externalLink(href: string, label: string) {
  if (!/^https?:\/\//iu.test(href) || !URL.canParse(href)) return;
  const url = new URL(href);
  if (url.username || url.password) return;
  return "[" + label + "](<" + url.href.replaceAll("|", "%7C") + ">)";
}

export function pageMarkdown(
  page: Item,
  vaultId: string,
  paths?: ReadonlyMap<string, string>,
  files = new Map<string, string>(),
) {
  const source = paths?.get(page.id) ?? "";
  let reduced = false;
  const attachment = attachmentPaths(files, source);
  function link(href: string, label: string) {
    const path = attachment(href, "file");
    if (path) return "[" + label + "](" + path + ")";
    const reference = pageReference(href, vaultId, source, paths);
    if (reference) return "[" + label + "](" + reference + ")";
    const external = externalLink(href, label);
    if (external) return external;
    reduced = true;
    return label;
  }
  function inline(value: unknown): string {
    if (Array.isArray(value)) return value.map(inline).join("");
    if (!isRecord(value)) return literal(string(value));
    if (value.type === "inlineMath" && isRecord(value.props)) {
      return literal(string(value.props.latex));
    }
    if (value.type === "link") return link(string(value.href), inline(value.content));
    if (value.type === "pageMention" && isRecord(value.props)) {
      const mention = resolvePageMentionDisplay(value.props, []);
      return link(mention.href ?? "", literal(mention.title));
    }
    if (typeof value.text !== "string") reduced = true;
    return literal(string(value.text));
  }
  function body(block: Record<string, unknown>, type: string, props: Record<string, unknown>) {
    if (type === "math") return codeBlock(props.latex, "latex");
    if (type === "codeBlock") return codeBlock(block.content, string(props.language));
    if (type === "table") return table(block.content, inline);
    if (["image", "audio", "video", "file"].includes(type)) {
      const name = string(props.name) || "attachment";
      const label = type === "image" ? string(props.alt).trim() || name : name;
      const path = attachment(string(props.url), name);
      if (!path) throw new Error("添付を変換できません");
      return (
        (type === "image" && /\.(png|jpe?g|gif|webp)$/iu.test(path) ? "!" : "") +
        "[" +
        literal(label) +
        "](" +
        path +
        ")" +
        (props.caption ? "\n\n" + literal(string(props.caption)) : "")
      );
    }
    const marker = prefix(type, props);
    if (!marker && type !== "paragraph") reduced = true;
    return marker + inline(block.content);
  }
  function blocks(values: unknown[], depth: number): string {
    if (depth > 64) throw new RangeError();
    return values
      .map((block) => {
        if (!isRecord(block)) throw new Error("本文を変換できません");
        const type = string(block.type);
        const current = body(block, type, isRecord(block.props) ? block.props : {});
        if (!Array.isArray(block.children) || !block.children.length) return current;
        const child = blocks(block.children, depth + 1);
        return (
          current + "\n\n" + (type.endsWith("ListItem") ? child.replace(/^/gmu, "    ") : child)
        );
      })
      .join("\n\n");
  }
  const title = page.title || "無題のページ";
  const markdown =
    "# " +
    literal(title) +
    "\n\n" +
    blocks(stripUnapprovedSuggestionsFromBlocks(page.blocks), 0) +
    "\n";
  return { markdown, files, reduced, name: markdownName(page) };
}
