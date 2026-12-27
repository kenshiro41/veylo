import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import NotionImportForm from "@/ui/settings/notion-import.client";

const actions = vi.hoisted(() => ({ prepare: vi.fn(), save: vi.fn(), report: vi.fn() }));
vi.mock("@/application/notion-import/notion-import.client", () => ({
  prepareNotionImport: actions.prepare,
}));
vi.mock("@/application/vault.client", () => ({
  importNotion: actions.save,
  report: actions.report,
}));
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  actions.prepare.mockReset().mockResolvedValue({ pages: [], attachments: [], warnings: [] });
  actions.save.mockReset();
  actions.report.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

it.for([
  { outcome: "success" as const, reportError: null as Error | null },
  { outcome: "failure" as const, reportError: new Error("Import storage failed") },
])(
  "does not close another dialog after a closed import's $outcome",
  async ({ outcome, reportError }) => {
    const { pending, finish } = createImportOutcome(outcome, reportError);
    actions.save.mockReturnValue(pending);
    const close = vi.fn();
    flushSync(() => root.render(createElement(NotionImportForm, { close })));
    await page
      .getByLabelText("Notionエクスポートファイル")
      .upload(new File(["# Notes"], "notes.md"));
    const button = page.getByRole("button", { name: "インポート", exact: true });
    await expect.element(button).toBeEnabled();
    await button.click();
    expect(actions.save).toHaveBeenCalledTimes(1);
    flushSync(() => root.render(createElement("div", null, "Another dialog")));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(close).not.toHaveBeenCalled();
    expect(container.textContent).toBe("Another dialog");
    expect(actions.report.mock.calls).toEqual(expectedReportCalls(reportError));
  },
);

it("clears a previous preview and prevents saving when parsing the next file fails", async () => {
  const close = vi.fn();
  flushSync(() => root.render(createElement(NotionImportForm, { close })));
  const input = page.getByLabelText("Notionエクスポートファイル");
  const button = page.getByRole("button", { name: "インポート", exact: true });
  await input.upload(new File(["# Notes"], "notes.md"));
  await expect.element(button).toBeEnabled();

  actions.prepare.mockRejectedValueOnce(new Error("CSVの引用符が不正です"));
  await input.upload(new File(['"unclosed'], "invalid.csv"));
  await expect.element(page.getByRole("alert")).toHaveTextContent("CSVの引用符が不正です");
  await expect.element(button).toBeDisabled();
  expect(actions.save).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
});

function createImportOutcome(outcome: "success" | "failure", error: Error | null) {
  let finish!: () => void;
  const pending = new Promise<void>((resolve, reject) => {
    finish = () => (outcome === "success" ? resolve() : reject(error));
  });
  return { pending, finish };
}

function expectedReportCalls(error: Error | null) {
  return error ? [[error]] : [];
}
