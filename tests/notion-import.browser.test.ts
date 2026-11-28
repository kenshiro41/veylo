import * as v from "valibot";
import { recordSchema } from "../packages/shared/src/index";
import { checkedObject } from "../packages/shared/src/validation";
const tableSchema = checkedObject({
  content: checkedObject({
    rows: v.array(checkedObject({ cells: v.array(v.array(checkedObject({ text: v.string() }))) })),
  }),
});
import { Zip, ZipDeflate, zipSync, strToU8 } from "fflate";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import {
  activeStore,
  closeAccountStore,
  createLocalVault,
  generateRecoveryKey,
  importNotion,
  lockVault,
  openVault,
  useVault,
  attachmentUrl,
} from "@/application/vault.client";
import { deleteAllAccountStores } from "../packages/storage/src/index";
import { VirtualPasskeyAuthenticator } from "./fixtures/local-passkey";
import { notionZip, png } from "./fixtures/notion-export";
import { requireValue } from "./fixtures/required";
const authenticator = new VirtualPasskeyAuthenticator();
vi.mock("@simplewebauthn/browser", () => ({
  startRegistration: vi.fn((input: Parameters<typeof authenticator.registerInput>[0]) =>
    authenticator.registerInput(input),
  ),
  startAuthentication: vi.fn((input: Parameters<typeof authenticator.authenticateInput>[0]) =>
    authenticator.authenticateInput(input),
  ),
}));
const currentDb = () => requireValue(activeStore());
const file = (bytes: Uint8Array, name = "notion.zip") => new File([new Uint8Array(bytes)], name);
beforeEach(async () => {
  await deleteAllAccountStores();
});
afterEach(async () => {
  if (useVault.getState().phase === "open") await lockVault();
  closeAccountStore();
  await deleteAllAccountStores();
  useVault.setState(useVault.getInitialState(), true);
});
it("restores page hierarchy, headings, lists, code, tables, attachments and page links", async () => {
  const data = await prepareNotionImport(file(notionZip()));
  const [root, child, csv, record] = data.pages;
  expect(data.pages.map((page) => page.title)).toEqual(["仕事", "子ページ", "タスク", "記録"]);
  expect(root.parentId).toBeNull();
  expect(child.parentId).toBe(root.id);
  expect(csv.parentId).toBe(root.id);
  expect(record.parentId).toBe(csv.id);
  expect(JSON.stringify(root.blocks).match(new RegExp(`#page=${child.id}`, "g"))).toHaveLength(2);
  expect(JSON.stringify(child.blocks)).toContain(`#page=${root.id}`);
  expect(child.blocks.map((block) => v.parse(recordSchema, block).type)).toEqual(
    expect.arrayContaining([
      "heading",
      "checkListItem",
      "numberedListItem",
      "codeBlock",
      "table",
      "image",
    ]) as unknown,
  );
  expect(JSON.stringify(child.blocks)).toContain("const answer = 42;");
  expect(data.attachments).toHaveLength(2);
  expect(data.warnings).toEqual([]);
  expect(JSON.stringify(csv.blocks)).toContain("タスク, 1");
  expect(JSON.stringify(csv.blocks)).toContain("一行目\\n二行目");
  expect(JSON.stringify(csv.blocks)).toContain('a\\"b');
});
it("reads nested exports and standalone Markdown and preserves unreferenced files", async () => {
  const nested = zipSync({ "Export.zip": notionZip(), "cover.png": png });
  const data = await prepareNotionImport(file(nested));
  expect(data.pages.at(-1)?.title).toBe("その他の添付ファイル");
  expect(data.attachments).toHaveLength(3);
  const markdown = await prepareNotionImport(file(strToU8("# 単独ページ\n\n本文"), "page.md"));
  expect(markdown.pages[0].title).toBe("単独ページ");
});
it("rejects unsafe ZIP paths, duplicates, truncated archives, excess output and unsupported formats", async () => {
  await expect(
    prepareNotionImport(file(zipSync({ "../page.md": strToU8("# 不正") }))),
  ).rejects.toThrow("パス");
  await expect(
    prepareNotionImport(file(zipSync({ "a/./page.md": strToU8("a"), "a/page.md": strToU8("b") }))),
  ).rejects.toThrow("重複");
  await expect(prepareNotionImport(file(notionZip().subarray(0, 45)))).rejects.toThrow();
  await expect(
    prepareNotionImport(file(zipSync({ "large.md": new Uint8Array(5 * 1024 * 1024 + 1) }))),
  ).rejects.toThrow("5MB");
  await expect(
    prepareNotionImport(file(zipSync({ "page.html": strToU8("<h1>HTML</h1>") }))),
  ).rejects.toThrow("Markdown & CSV");
  await expect(prepareNotionImport(file(strToU8("bad zip")))).rejects.toThrow("ZIP");
});
it("keeps unsafe links and external media out of imported blocks and reports missing assets", async () => {
  const data = await prepareNotionImport(
    file(
      strToU8(
        "# 安全\n\n[不正](javascript:alert%281%29)\n\n![外部画像](https://example.org/tracker.png)\n\n[失われた添付](missing.pdf)\n\n![SVG](drawing.svg)\n",
      ),
      "page.md",
    ),
  );
  const blocks = JSON.stringify(data.pages[0].blocks);
  expect(blocks).not.toContain("javascript:");
  expect(data.pages[0].blocks.some((b) => v.parse(recordSchema, b).type === "image")).toBe(false);
  expect(data.warnings.some((w) => w.includes("外部"))).toBe(true);
  expect(data.warnings.some((w) => w.includes("missing.pdf"))).toBe(true);
});
it("rejects malformed CSV without importing any pages", async () => {
  await expect(
    prepareNotionImport(file(strToU8('名前,説明\n"閉じない'), "database.csv")),
  ).rejects.toThrow("引用符");
  expect(activeStore()).toBeNull();
});
it.each(['a"b,c', 'a"b",c', '"closed"x,c', '"a""'])(
  "rejects malformed CSV quotes in %j",
  async (text) => {
    await expect(prepareNotionImport(file(strToU8(text), "table.csv"))).rejects.toThrow("引用符");
  },
);
it("preserves empty quoted cells, CR-only rows, escaped quotes, trailing commas and ragged rows", async () => {
  const data = await prepareNotionImport(
    file(strToU8('\uFEFFa,b,c\r"","a""b",\rshort\r'), "table.csv"),
  );
  const block = v.parse(tableSchema, data.pages[0].blocks[0]);
  expect(block.content.rows.map((row) => row.cells.map((cell) => cell[0].text))).toEqual([
    ["a", "b", "c"],
    ["", 'a"b', ""],
    ["short", "", ""],
  ]);
  const emptyCell = await prepareNotionImport(file(strToU8('""'), "empty-cell.csv"));
  expect(JSON.stringify(emptyCell.pages[0].blocks)).toContain('"text":""');
  await expect(prepareNotionImport(file(strToU8("\uFEFF"), "empty.csv"))).rejects.toThrow(
    "CSVが空",
  );
});
it("enforces CSV column and total-cell limits including padding of ragged rows", async () => {
  const row = Array(100).fill("a").join(",");
  const accepted = await prepareNotionImport(file(strToU8(row), "limit.csv"));
  expect(v.parse(tableSchema, accepted.pages[0].blocks[0]).content.rows[0].cells).toHaveLength(100);
  for (const text of [
    row + ",a",
    Array(501).fill(row).join("\n"),
    row + "\n" + Array(501).fill("a").join("\n"),
  ])
    await expect(prepareNotionImport(file(strToU8(text), "limit.csv"))).rejects.toThrow("セル数");
});
it.each(["/absolute.md", "C:drive.md", "back\\slash.md", "control\u0000.md"])(
  "rejects unsafe archive path %j",
  async (path) => {
    await expect(prepareNotionImport(file(zipSync({ [path]: strToU8("page") })))).rejects.toThrow(
      "パス",
    );
  },
);
it("normalizes unicode paths and rejects duplicates after normalization", async () => {
  await expect(
    prepareNotionImport(file(zipSync({ "é.md": strToU8("a"), "e\u0301.md": strToU8("b") }))),
  ).rejects.toThrow("重複");
});
it("ignores macOS metadata and empty directory entries", async () => {
  const data = await prepareNotionImport(
    file(
      zipSync({
        "folder/": new Uint8Array(),
        "__MACOSX/._page.md": strToU8("metadata"),
        ".DS_Store": strToU8("metadata"),
        "./folder/page.md": strToU8("# real page"),
      }),
    ),
  );
  expect(data.pages.map((page) => page.title)).toEqual(["real page"]);
  expect(data.attachments).toEqual([]);
});
it("rejects excessive nested archives, entry counts and UTF-8 corruption", async () => {
  let bytes = zipSync({ "page.md": strToU8("# page") });
  for (let i = 0; i < 4; i++) bytes = zipSync({ "nested.zip": bytes });
  await expect(prepareNotionImport(file(bytes))).rejects.toThrow("3階層");
  const entries = Object.fromEntries(
    Array.from({ length: 5001 }, (_, i) => [`__MACOSX/${i}`, new Uint8Array()]),
  );
  await expect(prepareNotionImport(file(zipSync(entries)))).rejects.toThrow("5000");
  await expect(prepareNotionImport(file(new Uint8Array([255]), "invalid.md"))).rejects.toThrow(
    "UTF-8",
  );
});
it("rejects damaged deflate streams and forged uncompressed sizes", async () => {
  const damaged = zipSync({ "page.md": strToU8("# page\n\nbody") });
  const header = new DataView(damaged.buffer, damaged.byteOffset, damaged.byteLength);
  const dataOffset = 30 + header.getUint16(26, true) + header.getUint16(28, true);
  damaged[dataOffset] = 7; // ZIP's deflate payload now starts with the reserved block type.
  await expect(prepareNotionImport(file(damaged))).rejects.toThrow("展開");
  const mismatched = zipSync({ "page.md": strToU8("# page\n\nbody") });
  const declared = new DataView(mismatched.buffer, mismatched.byteOffset, mismatched.byteLength);
  declared.setUint32(22, declared.getUint32(22, true) - 1, true);
  await expect(prepareNotionImport(file(mismatched))).rejects.toThrow(
    "ZIPファイルを展開できません",
  );
});
it("limits streamed attachment decompression even without a declared size", async () => {
  const chunks: Uint8Array[] = [];
  const zip = new Zip((error, chunk) => {
    if (error) throw error;
    chunks.push(chunk);
  });
  const page = new ZipDeflate("page.md");
  zip.add(page);
  page.push(strToU8("# page"), true);
  const asset = new ZipDeflate("large.bin");
  zip.add(asset);
  asset.push(new Uint8Array(5 * 1024 * 1024 + 1), true);
  zip.end();
  const archive = new File(
    chunks.map((chunk) => new Uint8Array(chunk)),
    "stream.zip",
  );
  await expect(prepareNotionImport(archive)).rejects.toThrow("ZIPファイルを展開できません");
});
it("rejects excess pages and attachments before saving anything", async () => {
  const pages = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`${i}.md`, strToU8("page")]),
  );
  await expect(prepareNotionImport(file(zipSync(pages)))).rejects.toThrow("1000件");
  const assets = Object.fromEntries(
    Array.from({ length: 1001 }, (_, i) => [`${i}.bin`, new Uint8Array()]),
  );
  await expect(
    prepareNotionImport(file(zipSync({ "page.md": strToU8("page"), ...assets }))),
  ).rejects.toThrow("添付ファイルは1回に1000件");
  expect(activeStore()).toBeNull();
});
it("rejects files at the input, page and attachment size boundaries", async () => {
  await expect(prepareNotionImport(file(new Uint8Array()))).rejects.toThrow("64MB");
  await expect(prepareNotionImport(file(new Uint8Array(64 * 1024 * 1024 + 1)))).rejects.toThrow(
    "64MB",
  );
  await expect(
    prepareNotionImport(file(new Uint8Array(5 * 1024 * 1024 + 1), "large.md")),
  ).rejects.toThrow("5MB");
  await expect(
    prepareNotionImport(file(strToU8("a".repeat(512 * 1024 + 1)), "large.md")),
  ).rejects.toThrow("512KB");
  await expect(prepareNotionImport(file(strToU8("<html>"), "page.html"))).rejects.toThrow(
    "Markdown & CSV",
  );
});
it("uses filename titles, truncates headings, and resolves safe local and external links", async () => {
  const data = await prepareNotionImport(
    file(
      zipSync({
        "root.md": strToU8("# " + "a".repeat(301)),
        "root/deep/child.markdown": strToU8(
          "[parent](../../root.md) [self](#heading) [mail](mailto:a@example.org) [phone](tel:123) [web](https://example.org) [escape](../../../missing.md) [bad escape](bad%ZZ.pdf)\n\n![svg](../drawing.svg)\n\n![html](../page.html)",
        ),
        "root/drawing.svg": strToU8("<svg/>"),
        "root/page.html": strToU8("<html/>"),
        "untitled.markdown": strToU8("plain text"),
      }),
    ),
  );
  const [root, child, plain] = data.pages;
  expect(root.title).toHaveLength(300);
  expect(plain.title).toBe("untitled");
  expect(child.parentId).toBe(root.id);
  const blocks = JSON.stringify(child.blocks);
  for (const link of [
    `#page=${root.id}`,
    `#page=${child.id}`,
    "mailto:a@example.org",
    "tel:123",
    "https://example.org",
  ])
    expect(blocks).toContain(link);
  expect(child.blocks.filter((block) => v.parse(recordSchema, block).type === "file")).toHaveLength(
    2,
  );
  expect(data.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("missing.md") as unknown,
      expect.stringContaining("bad%ZZ.pdf") as unknown,
    ]) as unknown,
  );
  expect(data.attachments).toHaveLength(2);
});
it("stores only encrypted pages and files atomically and can retry after a failed transaction", async () => {
  const recoveryKey = generateRecoveryKey();
  await createLocalVault(recoveryKey);
  const before = await currentDb().items.count();
  const beforeQueue = await currentDb().queue.toArray();
  const beforeRevisions = await currentDb().revisions.toArray();
  const failing = await prepareNotionImport(file(notionZip()));
  failing.pages[1].id = useVault.getState().items[0].id;
  await expect(importNotion(failing)).rejects.toThrow();
  expect(await currentDb().items.count()).toBe(before);
  expect(await currentDb().attachments.count()).toBe(0);
  expect(await currentDb().queue.toArray()).toEqual(beforeQueue);
  expect(await currentDb().revisions.toArray()).toEqual(beforeRevisions);
  expect(useVault.getState().items).toHaveLength(before);
  await lockVault();
  await openVault(recoveryKey);
  const data = await prepareNotionImport(file(notionZip()));
  await importNotion(data);
  expect(await currentDb().items.count()).toBe(before + 4);
  expect(await currentDb().attachments.count()).toBe(2);
  const persisted = JSON.stringify([
    await currentDb().items.toArray(),
    await currentDb().queue.toArray(),
    await currentDb().attachments.toArray(),
  ]);
  expect(persisted).not.toContain("移行テストの本文");
  expect(persisted).not.toContain("Notion attachment test");
  expect(persisted).not.toContain("manual.pdf");
  const child = requireValue(useVault.getState().items.find((page) => page.title === "子ページ"));
  const image = child.blocks.find((block) => v.parse(recordSchema, block).type === "image");
  const url = await attachmentUrl(
    v.parse(v.string(), v.parse(recordSchema, v.parse(recordSchema, image).props).url),
  );
  expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(png);
  URL.revokeObjectURL(url);
  await lockVault();
  await expect(importNotion(await prepareNotionImport(file(notionZip())))).rejects.toThrow(
    "ロック",
  );
});
it("handles malformed http links, query/hash SVG/HTML media, and nested ZIP size budgets", async () => {
  const data = await prepareNotionImport(
    file(
      zipSync({
        "page.md": strToU8(
          "# 検証\n\n[壊れたURL](https://) [不正ポート](https://example.org:abc)\n\n![図](my%20diagram.svg?v=1#top)\n\n![文書](doc.html#sec)\n",
        ),
        "my diagram.svg": strToU8("<svg/>"),
        "doc.html": strToU8("<html/>"),
      }),
    ),
  );
  const blocks = data.pages[0].blocks.map((block) => v.parse(recordSchema, block));
  const files = blocks.filter((block) => block.type === "file");
  expect(files).toHaveLength(2);
  expect(blocks.some((block) => block.type === "image")).toBe(false);
  expect(files.map((block) => v.parse(recordSchema, block.props).name)).toEqual([
    "my diagram.svg",
    "doc.html",
  ]);
  expect(data.warnings).toContain("安全でないリンクを除去しました。");

  const chunk = new Uint8Array(4.5 * 1024 * 1024);
  const inner = zipSync(
    {
      "page.md": strToU8("# 分割"),
      "a.bin": chunk,
      "b.bin": chunk,
      "c.bin": chunk,
      "d.bin": chunk,
      "e.bin": chunk,
      "f.bin": chunk,
      "g.bin": chunk,
      "h.bin": chunk,
    },
    { level: 0 },
  );
  const nested = zipSync({ "Export-Part-1.zip": inner }, { level: 0 });
  const nestedResult = await prepareNotionImport(file(nested));
  expect(nestedResult.pages.map((page) => page.title)).toContain("分割");
  expect(nestedResult.attachments).toHaveLength(8);
});
