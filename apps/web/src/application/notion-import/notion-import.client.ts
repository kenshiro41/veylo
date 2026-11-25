import { recordSchema, requireValue } from "@veylo/shared";
import { type Item, createItem, itemSchema } from "@veylo/core";
import { BlockNoteEditor } from "@blocknote/core";
import { Unzip, UnzipInflate } from "fflate";
const MB = 1024 * 1024;
const MAX_TOTAL = 64 * MB;
const MAX_FILES = 5000;
export interface NotionImport {
  pages: Item[];
  attachments: { reference: string; bytes: Uint8Array }[];
  warnings: string[];
}
function archivePath(path: string) {
  // eslint-disable-next-line no-control-regex -- Control characters are invalid in imported ZIP paths.
  if (/^[\\/]|^[a-z]:|[\\\u0000-\u001f]/i.test(path))
    throw new Error("ZIP内のファイルパスが不正です");
  const parts = path
    .normalize("NFC")
    .split("/")
    .filter((p) => p && p !== ".");
  if (parts.includes("..")) throw new Error("ZIP内のファイルパスが不正です");
  return parts.join("/");
}
function ignoredEntry(name: string, originalName: string) {
  return (
    !name ||
    originalName.endsWith("/") ||
    name.split("/").some((part) => part === "__MACOSX" || part === ".DS_Store")
  );
}
async function readFiles(file: File) {
  if (!file.size || file.size > MAX_TOTAL) throw new Error("インポートファイルは64MBまでです");
  const files = new Map<string, Uint8Array>();
  let total = 0;
  let count = 0;
  async function extract(bytes: Uint8Array, directory = "", depth = 0) {
    if (depth > 3) throw new Error("ZIPの入れ子は3階層までです");
    if (bytes[0] !== 80 || bytes[1] !== 75) throw new Error("ZIPファイルを読み込めません");
    const nested: { bytes: Uint8Array; directory: string }[] = [];
    const names = new Set<string>();
    let pending = 0;
    const unzip = new Unzip((entry) => {
      if (++count > MAX_FILES) throw new Error("ZIP内のファイル数が多すぎます（上限5000件）");
      const name = archivePath(entry.name);
      if (ignoredEntry(name, entry.name)) return;
      const path = `${directory}${name}`;
      if (names.has(path) || files.has(path))
        throw new Error("ZIP内に重複したファイルパスがあります");
      names.add(path);
      const isZip = /\.zip$/i.test(path);
      const limit = isZip ? MAX_TOTAL : 5 * MB;
      if (entry.originalSize !== undefined && entry.originalSize > limit)
        throw new Error(
          isZip ? "展開後のZIPが64MBを超えています" : "ZIP内のファイルは各5MBまでです",
        );
      const chunks: Uint8Array[] = [];
      let size = 0;
      pending++;
      entry.ondata = (error, chunk, final) => {
        if (error) throw new Error("ZIPファイルを展開できません");
        size += chunk.length;
        total += chunk.length;
        if (size > limit || total > MAX_TOTAL)
          throw new Error("展開後のサイズが上限を超えています（合計64MB・各ファイル5MB）");
        chunks.push(chunk);
        if (!final) return;
        pending--;
        if (entry.originalSize !== undefined && entry.originalSize !== size)
          throw new Error("ZIP内のファイルサイズが一致しません");
        const data = new Uint8Array(size);
        let offset = 0;
        for (const part of chunks) {
          data.set(part, offset);
          offset += part.length;
        }
        if (isZip)
          nested.push({ bytes: data, directory: path.slice(0, path.lastIndexOf("/") + 1) });
        else files.set(path, data);
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    for (let i = 0; i < bytes.length; i += 16384) {
      unzip.push(bytes.subarray(i, i + 16384), i + 16384 >= bytes.length);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    if (pending) throw new Error("ZIPファイルが途中で切れています");
    for (const child of nested) await extract(child.bytes, child.directory, depth + 1);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (/\.zip$/i.test(file.name)) await extract(bytes);
  else if (/\.(md|markdown|csv)$/i.test(file.name)) {
    if (file.size > 5 * MB) throw new Error("各ファイルは5MBまでです");
    files.set(archivePath(file.name), bytes);
  } else throw new Error("NotionのMarkdown & CSV形式のZIPを選択してください");
  return files;
} // CSVの引用符内の改行・カンマ・二重引用符も、表のセル内に保持する。
function csvRows(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = "";
  const state: { mode: "plain" | "quoted" | "closed" } = { mode: "plain" };
  let cells = 0;
  const cell = () => {
    if (++cells > 50000 || row.length >= 100) throw new Error("CSVのセル数が多すぎます");
    row.push(value);
    value = "";
    state.mode = "plain";
  };
  const quotedCharacter = (index: number) => {
    if (text[index] !== '"') {
      value += text[index];
      return index;
    }
    if (text[index + 1] === '"') {
      value += '"';
      return index + 1;
    }
    state.mode = "closed";
    return index;
  };
  const plainCharacter = (index: number) => {
    const char = text[index];
    if (char === '"') {
      if (value || state.mode === "closed") throw new Error("CSVの引用符の形式が不正です");
      state.mode = "quoted";
    } else if (char === ",") cell();
    else if (char === "\n" || char === "\r") {
      cell();
      rows.push(row);
      row = [];
      if (char === "\r" && text[index + 1] === "\n") return index + 1;
    } else {
      if (state.mode === "closed") throw new Error("CSVの引用符の形式が不正です");
      value += char;
    }
    return index;
  };
  for (let i = 0; i < text.length; i++)
    i = state.mode === "quoted" ? quotedCharacter(i) : plainCharacter(i);
  if (state.mode === "quoted") throw new Error("CSVの引用符が閉じられていません");
  if (value || row.length || state.mode === "closed") {
    cell();
    rows.push(row);
  }
  if (!rows.length) throw new Error("CSVが空です");
  const width = Math.max(...rows.map((r) => r.length));
  if (width * rows.length > 50000) throw new Error("CSVのセル数が多すぎます");
  return rows.map((r) => Array.from({ length: width }, (_, i) => r[i] ?? ""));
}
const sourceId = (path: string) =>
  path
    .match(/([0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:\.[^/.]+)?$/i)?.[1]
    .replaceAll("-", "")
    .toLowerCase();
const stem = (path: string) => path.replace(/\.(md|markdown|csv)$/i, "");
const filenameTitle = (path: string) =>
  requireValue(stem(path).split("/").at(-1)).replace(/\s+[0-9a-f]{32}$/i, "");
function relativePath(source: string, target: string) {
  const parts = source.split("/").slice(0, -1);
  for (const part of target.normalize("NFC").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}
function importedParent(path: string, parents: Map<string, string>) {
  let directory = path.slice(0, path.lastIndexOf("/"));
  if (!path.includes("/")) directory = "";
  while (directory) {
    if (parents.has(directory)) {
      return requireValue(parents.get(directory));
    }
    directory = directory.includes("/") ? directory.slice(0, directory.lastIndexOf("/")) : "";
  }
  return null;
}
function parseMarkdownPage(item: Item, editor: BlockNoteEditor, text: string) {
  const blocks = editor.tryParseMarkdownToBlocks(text);
  const first = blocks.at(0);
  if (first?.type === "heading" && first.props.level === 1) {
    item.title =
      first.content
        .map((c) => (c.type === "text" ? c.text : c.content.map((v) => v.text).join("")))
        .join("")
        .slice(0, 300) || item.title;
    blocks.shift();
  }
  item.blocks = blocks;
}
function parseImportedPage(
  item: Item,
  path: string,
  bytes: Uint8Array,
  {
    parents,
    editor,
    decoder,
  }: { parents: Map<string, string>; editor: BlockNoteEditor; decoder: TextDecoder },
) {
  item.parentId = importedParent(path, parents);
  if (bytes.length > 512 * 1024)
    throw new Error("Markdown・CSVは1ページ512KBまでです。分割して取り込んでください");
  let text: string;
  try {
    text = decoder.decode(bytes).replace(/^\uFEFF/, "");
  } catch {
    throw new Error("UTF-8以外のファイルは読み込めません");
  }
  item.title = filenameTitle(path).slice(0, 300) || "無題のページ";
  if (/\.csv$/i.test(path)) {
    item.blocks = [
      {
        type: "table",
        content: {
          type: "tableContent",
          headerRows: 1,
          rows: csvRows(text).map((cells) => ({
            cells: cells.map((candidateText) => [
              { type: "text", text: candidateText, styles: {} },
            ]),
          })),
        },
      },
    ];
  } else {
    parseMarkdownPage(item, editor, text);
  }
}
type ResolveImportLink = (url: string, media: boolean) => string | undefined;
interface ImportLinks {
  files: Map<string, Uint8Array>;
  pages: Map<string, Item>;
  ids: Map<string, string>;
  attachments: Map<string, { reference: string; bytes: Uint8Array }>;
  warnings: Set<string>;
}
function importLinkResolver(path: string, pageId: string, context: ImportLinks): ResolveImportLink {
  const { files, pages, ids, attachments, warnings } = context;
  const externalLink = (url: string, media: boolean) => {
    if (/^https?:/i.test(url)) {
      const parsed = new URL(url);
      const notion =
        /(^|\.)notion\.(so|site|com)$/i.test(parsed.hostname) && sourceId(parsed.pathname);
      if (notion && ids.has(notion))
        return { handled: true as const, url: `#page=${ids.get(notion)}` };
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
  const resolve = (url: string, media: boolean): string | undefined => {
    const external = externalLink(url, media);
    if (external.handled) return external.url;
    if (url.startsWith("#")) return `#page=${pageId}`;
    const target = url.split(/[?#]/)[0];
    let decoded: string;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
    const candidates = [relativePath(path, decoded), relativePath(path, target)];
    const found = candidates.find((p) => p !== undefined && files.has(p));
    if (found === undefined) {
      warnings.add(`参照先が見つかりません: ${url.slice(0, 180)}`);
      return;
    }
    const page = pages.get(found);
    if (page) return `#page=${page.id}`;
    let asset = attachments.get(found);
    if (!asset) {
      asset = { reference: crypto.randomUUID(), bytes: requireValue(files.get(found)) };
      attachments.set(found, asset);
    }
    return media ? `veylo-file:${asset.reference}` : `#file=${asset.reference}`;
  };
  return resolve;
}
function mediaName(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}
function rewriteMedia(node: Record<string, unknown>, resolve: ResolveImportLink) {
  const props = recordSchema.parse(node.props);
  const original = typeof props.url === "string" ? props.url : "";
  const url = resolve(original, true);
  if (!url?.startsWith("veylo-file:"))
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
  const name = requireValue(original.split("/").at(-1));
  return {
    ...node,
    type: /\.(svg|html?)$/i.test(name) ? "file" : node.type,
    props: { ...props, url, name: props.name || name },
  };
}
function importContentRewriter(resolve: ResolveImportLink) {
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value))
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
    if (typeof value !== "object" || value === null) return value;
    const node = recordSchema.parse(value);
    if (node.type === "link" && typeof node.href === "string") {
      const href = resolve(node.href, false);
      return href ? { ...node, href } : node.content;
    }
    if (typeof node.type === "string" && ["image", "video", "audio", "file"].includes(node.type))
      return rewriteMedia(node, resolve);
    return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, rewrite(child)]));
  };
  return rewrite;
}
export async function prepareNotionImport(file: File): Promise<NotionImport> {
  const files = await readFiles(file);
  const paths = [...files.keys()].filter((p) => /\.(md|markdown|csv)$/i.test(p));
  if (!paths.length)
    throw new Error(
      "MarkdownまたはCSVがありません。Notionで「Markdown & CSV」を選んでエクスポートしてください",
    );
  if (paths.length > 1000) throw new Error("ページは1回に1000件まで取り込めます");
  const pages = new Map(paths.map((path) => [path, createItem()]));
  const parents = new Map([...pages].map(([path, item]) => [stem(path), item.id]));
  const ids = new Map(
    [...pages].flatMap(([path, item]) => {
      const id = sourceId(path);
      return id ? [[id, item.id] as const] : [];
    }),
  );
  const attachments = new Map<string, { reference: string; bytes: Uint8Array }>();
  const warnings = new Set<string>();
  const editor = BlockNoteEditor.create();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const [path, item] of pages) {
    parseImportedPage(item, path, requireValue(files.get(path)), { parents, editor, decoder });
    const resolve = importLinkResolver(path, item.id, { files, pages, ids, attachments, warnings });
    const rewrite = importContentRewriter(resolve);
    item.blocks = itemSchema.shape.blocks.parse(rewrite(item.blocks));
    itemSchema.parse(item);
    await new Promise<void>((candidateResolve) => setTimeout(candidateResolve, 0));
  }
  const remaining = [...files].filter(([path]) => !pages.has(path) && !attachments.has(path));
  if (remaining.length) {
    const item = createItem();
    item.title = "その他の添付ファイル";
    item.blocks = remaining.map(([path, bytes]) => {
      const reference = crypto.randomUUID();
      attachments.set(path, { reference, bytes });
      return {
        type: "file",
        props: { url: `veylo-file:${reference}`, name: requireValue(path.split("/").at(-1)) },
      };
    });
    pages.set("", item);
  }
  if (attachments.size > 1000) throw new Error("添付ファイルは1回に1000件まで取り込めます");
  if (pages.size > 1000) throw new Error("ページは1回に1000件まで取り込めます");
  return {
    pages: [...pages.values()],
    attachments: [...attachments.values()],
    warnings: [...warnings],
  };
}
