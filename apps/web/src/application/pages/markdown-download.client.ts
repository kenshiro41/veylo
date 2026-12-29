import { capturePageRead, useVault } from "@/application/vault.client";

export async function downloadMarkdown(pageId: string, controller: AbortController) {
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
    return await exportMarkdown({ ...scope, assertCurrent });
  } finally {
    unsubscribe();
  }
}
