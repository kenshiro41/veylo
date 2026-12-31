import { Buffer } from "node:buffer";
import { deflateSync } from "node:zlib";
import { type Page, expect } from "@playwright/test";
import {
  createBackup,
  encryptAttachment,
  encryptItem,
  generateRecoveryKey,
  itemKey,
  setupVault,
} from "../../packages/crypto/src/index";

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

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crc]);
}

function createSolidPng(width: number, height: number, rgb: readonly [number, number, number]) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 3;
      raw[px] = rgb[0];
      raw[px + 1] = rgb[1];
      raw[px + 2] = rgb[2];
    }
  }
  const compressed = deflateSync(raw);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const SAMPLE_PNG_BYTES = createSolidPng(960, 240, [0xdb, 0xea, 0xfe]);
const SAMPLE_PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj<<>>endobj\n%%EOF", "utf8");

type EncryptedSampleBackup = {
  recoveryKey: string;
  buffer: Buffer;
};

let cachedDefaultBackup: Promise<EncryptedSampleBackup> | undefined;

async function buildEncryptedBackup(
  title: string,
  blocks: unknown[],
  attachments: { id: string; bytes: Uint8Array }[] = [],
): Promise<EncryptedSampleBackup> {
  const recoveryKey = generateRecoveryKey();
  const { bundle, keys } = await setupVault(recoveryKey);
  try {
    const vaultId = bundle.vaults[0].id;
    const key = itemKey(keys, { vaultId, keyVersion: 1 });
    const encryptedAssets = await Promise.all(
      attachments.map(({ id, bytes }) => encryptAttachment(key, vaultId, 1, bytes, id)),
    );
    const pageId = crypto.randomUUID();
    const item = {
      id: pageId,
      kind: "notes" as const,
      title,
      icon: "📄",
      tags: [] as string[],
      favorite: false,
      locked: false,
      parentId: null,
      order: 0,
      blocks,
    };
    const encryptedItem = await encryptItem(key, vaultId, 1, pageId, item);
    const backup = await createBackup(bundle, keys, [encryptedItem], encryptedAssets);
    return {
      recoveryKey,
      buffer: Buffer.from(JSON.stringify(backup), "utf8"),
    };
  } finally {
    keys.clear();
  }
}

function getDefaultSampleBackup(): Promise<EncryptedSampleBackup> {
  cachedDefaultBackup ??= (() => {
    const imageId = crypto.randomUUID();
    const fileId = crypto.randomUUID();
    return buildEncryptedBackup(
      "エディタの表示確認",
      [
        ...sampleBlocks,
        {
          type: "image",
          props: {
            url: `veylo-file:${imageId}`,
            name: "sample.png",
            caption: "画像の説明",
            previewWidth: 960,
          },
        },
        {
          type: "file",
          props: {
            url: `veylo-file:${fileId}`,
            name: `${"長いファイル名".repeat(12)}.pdf`,
          },
        },
        { type: "divider" },
        { type: "paragraph", content: "最後の段落" },
      ],
      [
        { id: imageId, bytes: SAMPLE_PNG_BYTES },
        { id: fileId, bytes: SAMPLE_PDF_BYTES },
      ],
    );
  })();
  return cachedDefaultBackup;
}

async function restoreBackupInBrowser(page: Page, sample: EncryptedSampleBackup) {
  await page.goto("/");
  await page.getByText("別の方法を使用", { exact: true }).click();
  await page.getByRole("button", { name: "暗号化バックアップから復元", exact: true }).click();
  await page.getByLabel("バックアップファイル").setInputFiles({
    name: "editor-sample.veylo",
    mimeType: "application/json",
    buffer: sample.buffer,
  });
  await page.getByRole("dialog").getByLabel("復旧キー", { exact: true }).fill(sample.recoveryKey);
  await page.getByRole("button", { name: "検証して復元", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".bn-editor")).toBeVisible();
  const closeMenu = page.getByRole("button", { name: "メニューを閉じる", exact: true });
  if (await closeMenu.isVisible()) await closeMenu.click();
}

/**
 * Restore the synthetic rich-editor sample via an encrypted backup so the fixture runs
 * identically against Production Preview and Vite dev server across Chromium, WebKit, and Firefox.
 */
export async function openSample(page: Page): Promise<string> {
  const sample = await getDefaultSampleBackup();
  await restoreBackupInBrowser(page, sample);
  await expect(page.locator('.bn-editor [data-content-type="table"]')).toBeVisible();
  const sampleImage = page.locator(".bn-editor img");
  await sampleImage.scrollIntoViewIfNeeded();
  await expect
    .poll(() =>
      sampleImage.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
    )
    .toBe(true);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator(".bn-toggle-button").first().click();
  await expect(page.getByText("詳細の内容", { exact: true })).toBeVisible();
  return sample.recoveryKey;
}

/**
 * Restore a custom encrypted backup page without importing Vite dev modules.
 */
export async function openCustomSample(
  page: Page,
  blocks: unknown[],
  title = "カスタム表示確認",
): Promise<string> {
  const sample = await buildEncryptedBackup(title, blocks);
  await restoreBackupInBrowser(page, sample);
  return sample.recoveryKey;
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
