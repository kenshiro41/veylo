import { zipSync } from "fflate";
import { runtime } from "@/application/vault-runtime.client";
import {
  type capturePageRead,
  ensurePageDocument,
  exportAttachment,
  hydratePages,
  pageDocument,
  useVault,
} from "@/application/vault.client";
import { requireValue } from "@veylo/shared";
import { markdownPaths, type MarkdownRange } from "./markdown-paths";
import { pageDeleted, readPage } from "./page-crdt.client";
import { pageMarkdown } from "./page-markdown";

type ReadScope = ReturnType<typeof capturePageRead>;
type Entries = Record<string, Uint8Array<ArrayBuffer>>;

function archiveFile(entries: Entries, name: string) {
  const archive = zipSync(entries, { level: 0 });
  try {
    return new File([archive], name + ".zip", { type: "application/zip" });
  } finally {
    archive.fill(0);
  }
}

async function packagePages(
  scope: ReadScope,
  paths: Map<string, string>,
  entries: Entries,
  { range, progress }: { range: MarkdownRange; progress?: (done: number, total: number) => void },
) {
  const files = new Map<string, string>();
  let size = 0;
  let reduced = false;
  let done = 0;

  for (const [id, path] of paths) {
    scope.assertCurrent();
    const page = await ensurePageDocument(id);
    scope.assertCurrent();
    if (pageDeleted(page)) throw new Error("削除済みのページです");
    const output = pageMarkdown(
      readPage(page),
      scope.vaultId,
      range === "page" ? undefined : paths,
      files,
    );
    reduced ||= output.reduced;
    const bytes = new TextEncoder().encode(output.markdown);
    entries[path] = bytes;
    size += bytes.length;
    if (bytes.length > 5 * 1024 * 1024 || size > 32 * 1024 * 1024) throw new RangeError();
    if (range === "page" && !files.size) {
      return { file: new File([bytes], path, { type: "text/markdown;charset=utf-8" }), reduced };
    }
    progress?.(++done, paths.size);
  }
  for (const [id, path] of files) {
    scope.assertCurrent();
    const bytes = await exportAttachment(id, scope);
    entries[path] = bytes;
    size += bytes.length;
    if (size > 32 * 1024 * 1024) throw new RangeError();
  }
  scope.assertCurrent();
  const name = range === "workspace" ? "workspace" : requireValue(paths.get(scope.id)).slice(0, -3);
  return { file: archiveFile(entries, name), reduced };
}
function download(file: File) {
  const link = document.createElement("a");
  link.download = file.name;
  const url = URL.createObjectURL(file);
  runtime.attachmentUrls.add(url);
  try {
    link.href = url;
    link.click();
    // Give the browser time to acquire the Blob. A lock releases it immediately.
    setTimeout(() => runtime.releaseAttachmentUrl(url), 1000);
  } catch (error) {
    runtime.releaseAttachmentUrl(url);
    throw error;
  }
}

export async function exportMarkdown(
  scope: ReadScope,
  range: MarkdownRange,
  progress?: (done: number, total: number) => void,
) {
  const { id, assertCurrent } = scope;
  assertCurrent();
  const paths = markdownPaths(useVault.getState().items, id, range);
  await hydratePages([...paths.keys()]);
  assertCurrent();
  const selected = await ensurePageDocument(id);
  assertCurrent();
  const entries: Entries = {};
  try {
    const { file, reduced } = await packagePages(scope, paths, entries, { range, progress });
    assertCurrent();
    const state = useVault.getState();
    const current = markdownPaths(state.items, id, range);
    if (pageDocument(id) !== selected || paths.size !== current.size) {
      throw new Error("ページ一覧が変更されました");
    }
    for (const [target, path] of paths) {
      // Idle documents can be evicted while reading a large workspace.
      const page = runtime.pageDocuments.get(target);
      if (
        current.get(target) !== path ||
        state.uncachedPages.has(target) ||
        (page && pageDeleted(page))
      ) {
        throw new Error("ページが変更されました");
      }
    }
    download(file);
    return reduced;
  } finally {
    for (const bytes of Object.values(entries)) bytes.fill(0);
  }
}
