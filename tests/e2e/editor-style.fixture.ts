import { type Page, expect } from "@playwright/test";
import type * as VaultClient from "@/application/vault.client";
import { createVault } from "../fixtures/browser/veylo.fixture";
const sampleBlocks = [
  {
    type: "heading",
    props: { level: 1, backgroundColor: "yellow" },
    content: "大きな見出し",
  },
  {
    type: "paragraph",
    props: { backgroundColor: "blue" },
    content: [
      { type: "text", text: "通常の本文。日本語の読みやすさと ", styles: {} },
      { type: "text", text: "太字", styles: { bold: true } },
      { type: "text", text: "・斜体・コード・リンクを確認します。", styles: {} },
      { type: "text", text: " const value = 42; ", styles: { code: true } },
      {
        type: "link",
        href: "https://example.com",
        content: [{ type: "text", text: "参考リンク", styles: {} }],
      },
    ],
  },
  {
    type: "heading",
    props: { level: 2, backgroundColor: "pink" },
    content: "中くらいの見出し",
  },
  {
    type: "bulletListItem",
    props: { backgroundColor: "purple" },
    content: "リストの項目",
    children: [
      {
        type: "bulletListItem",
        content: `子の項目 https://example.com/${"long-path/".repeat(20)}`,
      },
    ],
  },
  {
    type: "numberedListItem",
    props: { backgroundColor: "green" },
    content: "番号付きリスト",
  },
  {
    type: "checkListItem",
    props: { checked: false, backgroundColor: "yellow" },
    content: "長いタスクの本文で折り返したときもチェック欄が最初の行の中央に並ぶことを確認します。",
  },
  { type: "checkListItem", props: { checked: true }, content: "完了のタスク" },
  {
    type: "quote",
    props: { backgroundColor: "blue" },
    content: "引用文の読みやすさを確認します。",
  },
  {
    type: "toggleListItem",
    props: { backgroundColor: "orange" },
    content: "詳細を開く。長い見出しが折り返しても、開閉ボタンは最初の行に揃います。",
    children: [{ type: "paragraph", content: "詳細の内容" }],
  },
  { type: "heading", props: { level: 3, backgroundColor: "gray" }, content: "小さな見出し" },
  ...([1, 2, 3] as const).map((level) => ({
    type: "heading" as const,
    props: { level, isToggleable: true, backgroundColor: "yellow" },
    content: "長いトグル見出しが折り返しても、開閉ボタンは最初の行に揃います。",
    children: [{ type: "paragraph" as const, content: "見出しの子ブロック" }],
  })),
  {
    type: "codeBlock",
    props: { language: "javascript" },
    content: `const url = "https://example.com/${"long-path/".repeat(30)}";\nconsole.log(url);`,
  },
  {
    type: "table",
    content: {
      type: "tableContent",
      headerRows: 1,
      rows: [
        {
          cells: ["項目", "ステータス", "説明", "担当", "期日", "備考"].map((text) => [
            { type: "text", text, styles: {} },
          ]),
        },
        ...Array.from({ length: 3 }, (_, index) => ({
          cells: [
            `タスク${index + 1}`,
            "進行中",
            "長い説明があるセルの折り返し",
            "田中",
            "2026-11-12",
            "メモ",
          ].map((text) => [{ type: "text", text, styles: {} }]),
        })),
      ],
    },
  },
  {
    type: "paragraph",
    props: { backgroundColor: "green" },
    content: `https://example.com/${"long-url-without-spaces-".repeat(20)}`,
  },
  {
    type: "paragraph",
    props: { backgroundColor: "gray" },
    content: [
      {
        type: "text",
        text: `https://example.com/${"long-inline-code/".repeat(20)}`,
        styles: { code: true },
      },
    ],
  },
  {
    type: "paragraph",
    props: { backgroundColor: "blue" },
    content: [
      {
        type: "text",
        text: "背景色付きの文字が複数行に折り返しても、ブロックの内側に収まります。".repeat(3),
        styles: { backgroundColor: "yellow", italic: true },
      },
    ],
  },
];
export async function openSample(page: Page) {
  await createVault(page);
  await expect(page.locator(".bn-editor")).toBeVisible();
  await page.evaluate(
    async ({ sample, modulePath }) => {
      // Load inside the browser context because Playwright cannot serialize Node module bindings.
      const imported: unknown = await import(modulePath);
      function assertVaultClient(value: unknown): asserts value is typeof VaultClient {
        if (
          typeof value !== "object" ||
          value === null ||
          !("useVault" in value) ||
          !("uploadAttachment" in value) ||
          !("updatePage" in value)
        ) {
          throw new Error(`Vault module ${modulePath} is unavailable`);
        }
      }
      assertVaultClient(imported);
      const item = imported.useVault.getState().items[0];
      const canvas = document.createElement("canvas");
      canvas.width = 960;
      canvas.height = 240;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Canvas is unavailable");
      context.fillStyle = "#dbeafe";
      context.fillRect(0, 0, 960, 240);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((value) => resolve(value ?? new Blob()), "image/png"),
      );
      const image = await imported.uploadAttachment(
        new File([blob], "sample.png", { type: "image/png" }),
        item,
      );
      const file = await imported.uploadAttachment(
        new File(["attachment"], "sample.pdf", { type: "application/pdf" }),
        item,
      );
      await imported.updatePage(item.id, {
        title: "エディタの表示確認",
        blocks: [
          ...sample,
          {
            type: "image",
            props: { url: image, name: "sample.png", caption: "画像の説明", previewWidth: 960 },
          },
          { type: "file", props: { url: file, name: `${"長いファイル名".repeat(12)}.pdf` } },
          { type: "divider" },
          { type: "paragraph", content: "最後の段落" },
        ],
      });
    },
    { sample: sampleBlocks, modulePath: "/src/application/vault.client.ts" },
  );
  await expect(page.locator('.bn-editor [data-content-type="table"]')).toBeVisible();
  await expect
    .poll(() =>
      page
        .locator(".bn-editor img")
        .evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    )
    .toBe(true);
  await page.locator(".bn-toggle-button").first().click();
  await expect(page.getByText("詳細の内容", { exact: true })).toBeVisible();
}
export async function selectSampleText(page: Page) {
  const bold = page.getByLabel("ページ本文").getByText("太字", { exact: true });
  // Click first so the target is in the viewport and the editor owns focus.
  // A double-click may select the entire Japanese paragraph instead of this span.
  await bold.click();
  await expect(bold).toBeInViewport();
  await bold.evaluate((element) => {
    const selection = window.getSelection();
    if (!selection) throw new Error("Missing editor selection");
    const range = document.createRange();
    range.selectNodeContents(element);
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await expect.poll(() => page.evaluate(() => getSelection()?.toString())).toBe("太字");
}
