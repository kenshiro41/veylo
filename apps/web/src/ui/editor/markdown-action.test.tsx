import { createElement } from "react";
import { flushSync } from "react-dom";
import { type Root, createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { downloadMarkdown } from "@/application/pages/markdown-download.client";
import { MarkdownAction, MarkdownDialog } from "@/ui/editor/markdown-action.client";

vi.mock("@/application/pages/markdown-download.client", () => ({
  downloadMarkdown: vi.fn(),
}));

const downloadMock = vi.mocked(downloadMarkdown);
const closeMock = vi.fn();

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  downloadMock.mockReset();
  closeMock.mockReset();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

it("opens and closes the dialog from MarkdownAction and closes after a clean download", async () => {
  downloadMock.mockImplementation(async (_pageId, _controller, _range, onProgress) => {
    onProgress?.(1, 2);
    onProgress?.(2, 2);
    return false;
  });

  flushSync(() => root.render(createElement(MarkdownAction, { pageId: "page-1" })));
  await page.getByRole("button", { name: "Markdownを書き出す" }).click();
  await expect.element(page.getByRole("dialog", { name: "Markdownを書き出す" })).toBeVisible();

  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect
    .element(page.getByRole("dialog", { name: "Markdownを書き出す" }))
    .not.toBeInTheDocument();
  expect(downloadMock).toHaveBeenCalledWith(
    "page-1",
    expect.any(AbortController),
    "page",
    expect.any(Function),
  );
});

it("changes range, shows reduced notice, and reports RangeError, offline, generic, and abort errors", async () => {
  flushSync(() =>
    root.render(createElement(MarkdownDialog, { pageId: "page-2", close: closeMock })),
  );

  // Switch range to subtree and workspace
  const select = page.getByRole("combobox");
  await select.selectOptions("subtree");
  await expect.element(page.getByText(/添付を含めて ZIP にまとめます/)).toBeVisible();
  await select.selectOptions("workspace");

  // Reduced output keeps dialog open with notice
  downloadMock.mockResolvedValueOnce(true);
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect
    .element(page.getByText("一部のリンクやブロックを省略してダウンロードを開始しました。"))
    .toBeVisible();
  expect(closeMock).not.toHaveBeenCalled();

  // RangeError
  downloadMock.mockRejectedValueOnce(new RangeError("too big"));
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect.element(page.getByText("容量または件数の上限を超えています。")).toBeVisible();

  // Offline error
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  downloadMock.mockRejectedValueOnce(new Error("offline"));
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect
    .element(
      page.getByText("オフラインで本文または添付を取得できません。接続後に再試行してください。"),
    )
    .toBeVisible();

  // Generic online error
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  downloadMock.mockRejectedValueOnce(new Error("boom"));
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect
    .element(page.getByText("書き出せませんでした。本文・添付の取得と閲覧権限を確認してください。"))
    .toBeVisible();

  // Aborted controller error
  downloadMock.mockImplementationOnce(async (_id, controller) => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  });
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect
    .element(
      page.getByText(
        "ページまたは権限が変更されたため、書き出しを中止しました。必要に応じて再試行してください。",
      ),
    )
    .toBeVisible();
});

it("aborts in-flight download when clicking cancel and displays progress while busy", async () => {
  let activeController: AbortController | undefined;
  let resolveDownload: (() => void) | undefined;
  downloadMock.mockImplementationOnce((_id, controller, _range, onProgress) => {
    activeController = controller;
    onProgress?.(1, 3);
    return new Promise<boolean>((resolve) => {
      resolveDownload = () => resolve(false);
    });
  });

  flushSync(() =>
    root.render(createElement(MarkdownDialog, { pageId: "page-3", close: closeMock })),
  );
  await page.getByRole("button", { name: "書き出す", exact: true }).click();
  await expect.element(page.getByText("1 / 3 ページを変換しました")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "書き出し中…" })).toBeDisabled();

  await page.getByRole("button", { name: "キャンセル" }).click();
  expect(activeController?.signal.aborted).toBe(true);
  expect(closeMock).toHaveBeenCalledTimes(1);
  resolveDownload?.();
});
