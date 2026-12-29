import { zipSync } from "fflate";
import { runtime } from "@/application/vault-runtime.client";
import {
  type capturePageRead,
  ensurePageDocument,
  exportAttachment,
  hydratePages,
  pageDocument,
} from "@/application/vault.client";
import { pageDeleted, readPage } from "./page-crdt.client";
import { pageMarkdown } from "./page-markdown";

type ReadScope = ReturnType<typeof capturePageRead>;

async function packagePage(output: ReturnType<typeof pageMarkdown>, scope: ReadScope) {
  const { name, markdown, files } = output;
  const text = new TextEncoder().encode(markdown);
  const entries: Record<string, Uint8Array<ArrayBuffer>> = { [name + ".md"]: text };
  let size = text.length;
  try {
    if (size > 5 * 1024 * 1024) throw new RangeError();
    if (!files.size) return new File([text], name + ".md", { type: "text/markdown;charset=utf-8" });
    for (const [id, path] of files) {
      scope.assertCurrent();
      const bytes = await exportAttachment(id, scope);
      entries[path] = bytes;
      size += bytes.length;
      if (size > 32 * 1024 * 1024) throw new RangeError();
    }
    scope.assertCurrent();
    const archive = zipSync(entries, { level: 0 });
    try {
      return new File([archive], name + ".zip", { type: "application/zip" });
    } finally {
      archive.fill(0);
    }
  } finally {
    for (const bytes of Object.values(entries)) bytes.fill(0);
  }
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

export async function exportMarkdown(scope: ReadScope) {
  const { id, assertCurrent } = scope;
  assertCurrent();
  await hydratePages([id]);
  assertCurrent();
  const page = await ensurePageDocument(id);
  assertCurrent();
  if (pageDeleted(page)) throw new Error("削除済みのページです");
  const output = pageMarkdown(readPage(page), scope.vaultId);
  const file = await packagePage(output, scope);
  assertCurrent();
  if (pageDocument(id) !== page || pageDeleted(page)) throw new Error("ページが変更されました");
  download(file);
  return output.reduced;
}
