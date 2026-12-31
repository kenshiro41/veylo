import { capturePageRead, useVault } from "@/application/vault.client";
import type { MarkdownRange } from "./markdown-paths";

export async function downloadMarkdown(
  pageId: string,
  controller: AbortController,
  range: MarkdownRange = "page",
  progress?: (done: number, total: number) => void,
) {
  const scope = capturePageRead(pageId, controller.signal);
  const assertCurrent = () => {
    scope.assertCurrent();
    if (useVault.getState().selected !== pageId) throw new Error("ページが変更されました");
  };
  assertCurrent();
  const unsubscribe = useVault.subscribe(() => {
    try {
      assertCurrent();
    } catch {
      controller.abort();
    }
  });
  try {
    const { exportMarkdown } = await import("@/application/pages/export-markdown.client");
    return await exportMarkdown({ ...scope, assertCurrent }, range, progress);
  } finally {
    unsubscribe();
  }
}
