import { BlockNoteEditor } from "@blocknote/core";
import { Unzip, UnzipInflate } from "fflate";
import * as v from "valibot";
import {
  importContentRewriter,
  importLinkResolver,
  sourceId,
} from "@/application/notion-import/notion-import-links.client";
import { normalizeImportedMathBlocks } from "@/application/notion-import/notion-import-math";
import { inferCalloutVariantFromText } from "@/application/pages/editor-block-models";
import { editorSchema } from "@/application/pages/editor-schema.client";
import { type Item, createItem, itemSchema } from "@veylo/core";
import { isRecord, requireValue } from "@veylo/shared";
import { folderPages, readFrontmatter, wikiIndex } from "./markdown-vault";
const MB = 1024 * 1024;
const MAX_TOTAL = 64 * MB;
const EXTRACTED_LIMIT_ERROR =
  "展開後のサイズが上限を超えています（合計64MB、通常ファイルは各5MB、入れ子ZIPは各64MBまで）";
const MAX_FILES = 5000;
export interface NotionImport {
  pages: Item[];
  attachments: { reference: string; bytes: Uint8Array }[];
  warnings: string[];
}
function archivePath(path: string) {
  // eslint-disable-next-line no-control-regex -- Control characters are invalid in imported ZIP paths.
  if (/^[\\/]|^[a-z]:|[\\\u0000-\u001f]/i.test(path)) {
    throw new Error("ZIP内のファイルパスが不正です");
  }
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
    name
      .split("/")
      .some(
        (part) =>
          part === ".obsidian" || part === ".trash" || part === "__MACOSX" || part === ".DS_Store",
      )
  );
}
function createImportYield() {
  // Yield after a short work slice rather than paying the browser's timer clamp for every chunk.
  let deadline = performance.now() + 8;
  return async () => {
    if (performance.now() < deadline) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    deadline = performance.now() + 8;
  };
}
async function readFiles(file: File, yieldIfNeeded: () => Promise<void>) {
  if (!file.size) throw new Error("空のファイルは取り込めません");
  if (file.size > MAX_TOTAL) throw new Error("インポートファイルは64MBまでです");
  const files = new Map<string, Uint8Array>();
  const extracted = { files: 0, nested: 0 };
  let count = 0;
  const trackExtracted = (isZip: boolean, size: number, limit: number, added: number) => {
    const key = isZip ? "nested" : "files";
    extracted[key] += added;
    if (size > limit || extracted[key] > MAX_TOTAL) throw new Error(EXTRACTED_LIMIT_ERROR);
  };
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
      if (names.has(path) || files.has(path)) {
        throw new Error("ZIP内に重複したファイルパスがあります");
      }
      names.add(path);
      const isZip = /\.zip$/i.test(path);
      const limit = isZip ? MAX_TOTAL : 5 * MB;
      if (entry.originalSize !== undefined && entry.originalSize > limit) {
        throw new Error(
          isZip ? "展開後のZIPが64MBを超えています" : "ZIP内のファイルは各5MBまでです",
        );
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      pending++;
      entry.ondata = (error, chunk, final) => {
        if (error) throw new Error("ZIPファイルを展開できません");
        size += chunk.length;
        trackExtracted(isZip, size, limit, chunk.length);
        chunks.push(chunk);
        if (!final) return;
        pending--;
        if (entry.originalSize !== undefined && entry.originalSize !== size) {
          throw new Error("ZIP内のファイルサイズが一致しません");
        }
        const data = new Uint8Array(size);
        let offset = 0;
        for (const part of chunks) {
          data.set(part, offset);
          offset += part.length;
        }
        if (isZip) {
          nested.push({ bytes: data, directory: path.slice(0, path.lastIndexOf("/") + 1) });
        } else {
          files.set(path, data);
        }
      };
      entry.start();
    });
    unzip.register(UnzipInflate);
    for (let i = 0; i < bytes.length; i += 16384) {
      unzip.push(bytes.subarray(i, i + 16384), i + 16384 >= bytes.length);
      await yieldIfNeeded();
    }
    if (pending) throw new Error("ZIPファイルが途中で切れています");
    for (const child of nested) await extract(child.bytes, child.directory, depth + 1);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (/\.zip$/i.test(file.name)) {
    await extract(bytes);
  } else if (/\.(md|markdown|csv)$/i.test(file.name)) {
    if (file.size > 5 * MB) throw new Error("各ファイルは5MBまでです");
    files.set(archivePath(file.name), bytes);
  } else {
    throw new Error("Markdown・CSV または ZIP を選択してください");
  }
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
    } else if (char === ",") {
      cell();
    } else if (char === "\n" || char === "\r") {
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
  for (let i = 0; i < text.length; i++) {
    i = state.mode === "quoted" ? quotedCharacter(i) : plainCharacter(i);
  }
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
const stem = (path: string) => path.replace(/\.(md|markdown|csv)$/i, "");
const filenameTitle = (path: string) =>
  requireValue(stem(path).split("/").at(-1)).replace(/\s+[0-9a-f]{32}$/i, "");
function importedParent(path: string, parents: Map<string, string>) {
  return parents.get(path.split("/").slice(0, -1).join("/")) ?? null;
}
function extractBlockText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((node) => {
      if (!isRecord(node)) return "";
      if (typeof node.text === "string") return node.text;
      return Array.isArray(node.content) ? extractBlockText(node.content) : "";
    })
    .join("");
}

function stripPrefixFromInline(
  content: unknown,
  prefixLength: number,
): { nodes: unknown[]; remaining: number } {
  if (!Array.isArray(content)) return { nodes: [], remaining: prefixLength };
  let remaining = prefixLength;
  const nodes: unknown[] = [];
  for (const node of content) {
    if (remaining <= 0 || !isRecord(node)) {
      nodes.push(node);
      continue;
    }
    if (typeof node.text === "string") {
      if (node.text.length <= remaining) {
        remaining -= node.text.length;
        continue;
      }
      nodes.push({ ...node, text: node.text.slice(remaining) });
      remaining = 0;
      continue;
    }
    if (Array.isArray(node.content)) {
      const nested = stripPrefixFromInline(node.content, remaining);
      remaining = nested.remaining;
      if (nested.nodes.length > 0) {
        nodes.push({ ...node, content: nested.nodes });
      }
      continue;
    }
    nodes.push(node);
  }
  return { nodes, remaining };
}

function stripPrefixFromInlineContent(content: unknown, prefixLength: number): unknown[] {
  return stripPrefixFromInline(content, prefixLength).nodes;
}

function normalizeQuoteToCallout(
  raw: Record<string, unknown>,
  children: unknown[] | undefined,
): Record<string, unknown> | null {
  const text = extractBlockText(raw.content);
  const detected = inferCalloutVariantFromText(text);
  if (!detected) return null;
  const prefixLength = text.length - detected.stripped.length;
  return {
    ...raw,
    type: "callout",
    props: { ...(isRecord(raw.props) ? raw.props : {}), variant: detected.variant },
    content: stripPrefixFromInlineContent(raw.content, prefixLength),
    ...(children ? { children } : {}),
  };
}

function normalizeImportedBlock(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const children = Array.isArray(raw.children)
    ? raw.children.map(normalizeImportedBlock)
    : undefined;
  if (
    raw.type === "paragraph" &&
    /^(?:\[_?TOC_?\]|\[\[_?TOC_?\]\])$/i.test(extractBlockText(raw.content).trim())
  ) {
    return {
      ...(raw.id ? { id: raw.id } : {}),
      type: "tableOfContents",
      props: {},
      ...(children ? { children } : {}),
    };
  }
  if (raw.type === "quote") {
    const callout = normalizeQuoteToCallout(raw, children);
    if (callout) return callout;
  }
  return children ? { ...raw, children } : raw;
}

function parseMarkdownPage(item: Item, editor: typeof editorSchema.BlockNoteEditor, text: string) {
  const blocks: unknown[] = normalizeImportedMathBlocks(
    editor.tryParseMarkdownToBlocks(text).map(normalizeImportedBlock),
  );
  const first = blocks.at(0);
  if (
    isRecord(first) &&
    first.type === "heading" &&
    isRecord(first.props) &&
    first.props.level === 1
  ) {
    item.title = extractBlockText(first.content).slice(0, 300) || item.title;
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
  }: {
    parents: Map<string, string>;
    editor: typeof editorSchema.BlockNoteEditor;
    decoder: TextDecoder;
  },
) {
  item.parentId = importedParent(path, parents);
  if (bytes.length > 512 * 1024) {
    throw new Error("Markdown・CSVは1ページ512KBまでです。分割して取り込んでください");
  }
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
    parseMarkdownPage(item, editor, readFrontmatter(item, text));
  }
}
export async function prepareNotionImport(file: File): Promise<NotionImport> {
  const yieldIfNeeded = createImportYield();
  const files = await readFiles(file, yieldIfNeeded);
  const paths = [...files.keys()].filter((p) => /\.(md|markdown|csv)$/i.test(p));
  if (!paths.length) {
    throw new Error("ZIP 内に Markdown または CSV がありません");
  }
  if (paths.length > 1000) throw new Error("ページは1回に1000件まで取り込めます");
  const pages = new Map(paths.map((path) => [path, createItem()]));
  const parents = new Map([...pages].map(([path, item]) => [stem(path), item.id]));
  const folders = folderPages(paths, parents);
  const wiki = wikiIndex(files);
  const ids = new Map(
    [...pages].flatMap(([path, item]) => {
      const id = sourceId(path);
      return id ? [[id, item.id] as const] : [];
    }),
  );
  const attachments = new Map<string, { reference: string; bytes: Uint8Array }>();
  const warnings = new Set<string>();
  const editor = BlockNoteEditor.create({ schema: editorSchema });
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const [path, item] of pages) {
    parseImportedPage(item, path, requireValue(files.get(path)), { parents, editor, decoder });
    const resolve = importLinkResolver(path, item.id, {
      files,
      pages,
      ids,
      attachments,
      warnings,
      wiki,
    });
    const rewrite = importContentRewriter(resolve, !/\.csv$/i.test(path));
    item.blocks = v.parse(itemSchema.pipe[1].entries.blocks, rewrite(item.blocks));
    v.parse(itemSchema, item);
    await yieldIfNeeded();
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
  if (pages.size + folders.length > 1000) throw new Error("ページは1回に1000件まで取り込めます");
  return {
    pages: [...pages.values(), ...folders],
    attachments: [...attachments.values()],
    warnings: [...warnings],
  };
}
