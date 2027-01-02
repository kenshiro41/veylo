import * as v from "valibot";
import { recordSchema } from "../packages/shared/src/index";
import { checkedObject } from "../packages/shared/src/validation";
const tableSchema = checkedObject({
  content: checkedObject({
    rows: v.array(checkedObject({ cells: v.array(v.array(checkedObject({ text: v.string() }))) })),
  }),
});
import { Zip, ZipDeflate, zipSync, strToU8 } from "fflate";
import { expect, it, vi } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";
import { notionZip, png } from "./fixtures/notion-export";
const file = (bytes: Uint8Array, name = "notion.zip") => new File([new Uint8Array(bytes)], name);
it("restores page hierarchy, headings, lists, code, tables, attachments and page links", async () => {
  const data = await prepareNotionImport(file(notionZip()));
  const [root, child, csv, record] = data.pages;
  expect(data.pages.map((page) => page.title)).toStrictEqual([
    "仕事",
    "子ページ",
    "タスク",
    "記録",
  ]);
  expect(root.parentId).toBeNull();
  expect(child.parentId).toBe(root.id);
  expect(csv.parentId).toBe(root.id);
  expect(record.parentId).toBe(csv.id);
  expect(JSON.stringify(root.blocks).match(new RegExp(`#page=${child.id}`, "g"))).toHaveLength(2);
  expect(JSON.stringify(child.blocks)).toContain(`#page=${root.id}`);
  expect(child.blocks.map((block) => v.parse(recordSchema, block).type)).toStrictEqual(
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
  expect(data.warnings).toStrictEqual([]);
  expect(JSON.stringify(csv.blocks)).toContain("タスク, 1");
  expect(JSON.stringify(csv.blocks)).toContain("一行目\\n二行目");
  expect(JSON.stringify(csv.blocks)).toContain('a\\"b');
});
it.for([7, 8])("respects the import work budget at %d ms", async (elapsed) => {
  const archive = file(notionZip());
  const read = archive.arrayBuffer.bind(archive);
  let now = 0;
  let yielded = false;
  let yieldedAgain = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let nextTimer: ReturnType<typeof setTimeout> | undefined;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const readSpy = vi.spyOn(archive, "arrayBuffer").mockImplementation(async () => {
    const bytes = await read();
    now = elapsed;
    timer = setTimeout(() => {
      yielded = true;
      // Time spent in other browser work must not consume the next import slice.
      now = 100;
      nextTimer = setTimeout(() => {
        yieldedAgain = true;
      }, 0);
    }, 0);
    return bytes;
  });
  try {
    const result = await prepareNotionImport(archive);
    expect(yielded).toBe(elapsed === 8);
    expect(yieldedAgain).toBe(false);
    expect(result.pages).toHaveLength(4);
    expect(result.attachments).toHaveLength(2);
  } finally {
    clearTimeout(timer);
    clearTimeout(nextTimer);
    clock.mockRestore();
    readSpy.mockRestore();
  }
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
  await expect(prepareNotionImport(file(notionZip().subarray(0, 45)))).rejects.toThrow(
    "ZIP 内に Markdown または CSV がありません",
  );
  await expect(
    prepareNotionImport(file(zipSync({ "large.md": new Uint8Array(5 * 1024 * 1024 + 1) }))),
  ).rejects.toThrow("5MB");
  await expect(
    prepareNotionImport(file(zipSync({ "page.html": strToU8("<h1>HTML</h1>") }))),
  ).rejects.toThrow("Markdown");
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
it.for(['a"b,c', 'a"b",c', '"closed"x,c', '"a""'])(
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
  expect(block.content.rows.map((row) => row.cells.map((cell) => cell[0].text))).toStrictEqual([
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
  ]) {
    await expect(prepareNotionImport(file(strToU8(text), "limit.csv"))).rejects.toThrow("セル数");
  }
});
it.for(["/absolute.md", "C:drive.md", "back\\slash.md", "control\u0000.md"])(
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
  expect(data.pages.map((page) => page.title)).toStrictEqual(["real page", "folder"]);
  expect(data.attachments).toStrictEqual([]);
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
  const zip = new Zip(collectZipChunk(chunks));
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
it("rejects files at the input, page and attachment size boundaries", async () => {
  await expect(prepareNotionImport(file(new Uint8Array()))).rejects.toThrow(
    "空のファイルは取り込めません",
  );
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
    "Markdown",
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
  const [root, child, plain, deep] = data.pages;
  expect(root.title).toHaveLength(300);
  expect(plain.title).toBe("untitled");
  expect(deep).toMatchObject({ title: "deep", parentId: root.id });
  expect(child.parentId).toBe(deep.id);
  const blocks = JSON.stringify(child.blocks);
  for (const link of [
    `#page=${root.id}`,
    `#page=${child.id}`,
    "mailto:a@example.org",
    "tel:123",
    "https://example.org",
  ]) {
    expect(blocks).toContain(link);
  }
  expect(child.blocks.filter((block) => v.parse(recordSchema, block).type === "file")).toHaveLength(
    2,
  );
  expect(data.warnings).toStrictEqual(
    expect.arrayContaining([
      expect.stringContaining("missing.md") as unknown,
      expect.stringContaining("bad%ZZ.pdf") as unknown,
    ]) as unknown,
  );
  expect(data.attachments).toHaveLength(2);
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
  expect(files.map((block) => v.parse(recordSchema, block.props).name)).toStrictEqual([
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
it("rejects an unterminated CSV field", async () => {
  await expect(
    prepareNotionImport(file(strToU8('名前,説明\n"閉じない'), "database.csv")),
  ).rejects.toThrow("引用符");
});
it("rejects excess pages and attachments", async () => {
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
});

function collectZipChunk(chunks: Uint8Array[]) {
  return (error: unknown, chunk: Uint8Array) => {
    if (error) throw error;
    chunks.push(chunk);
  };
}

it("imports a wrapped Vault with tags, wiki links, math and local embeds", async () => {
  const data = await prepareNotionImport(
    file(
      zipSync({
        "Vault/Notes/A.md": strToU8(
          "---\ntags: [work, '#日本語', work]\n---\n# Alpha\n\n[[B#part|参照]] and $x$\n\n![[assets/pic.png|120]]\n\n`[[B]]`\n\n```\n[[B]]\n```",
        ),
        "Vault/B.md": strToU8("---\ntags:\n  - nested/tag\n---\n[[Notes/A]]"),
        "Vault/assets/pic.png": png,
        "Vault/.obsidian/plugins/script.js": strToU8("ignored"),
      }),
    ),
  );
  const [a, b, vault, notes] = data.pages;
  expect(data.pages).toHaveLength(4);
  expect(notes.parentId).toBe(vault.id);
  expect(a).toMatchObject({ title: "Alpha", parentId: notes.id, tags: ["work", "日本語"] });
  expect(b.tags).toStrictEqual(["nested/tag"]);
  expect(JSON.stringify(b.blocks)).toContain("#page=" + a.id);
  expect(JSON.stringify(a.blocks)).toContain("#page=" + b.id);
  expect(JSON.stringify(a.blocks)).toContain("inlineMath");
  expect(JSON.stringify(a.blocks).match(/\[\[B\]\]/g)).toHaveLength(2);
  expect(data.attachments).toHaveLength(1);
  expect(a.blocks[1]).toMatchObject({
    type: "image",
    props: { url: "veylo-file:" + data.attachments[0].reference },
  });
  expect(data.warnings).toStrictEqual([]);
});

it("keeps ambiguous wiki names as text and resolves explicit paths without expanding YAML aliases", async () => {
  const data = await prepareNotionImport(
    file(
      zipSync({
        "Vault/index.md": strToU8(
          "---\nlist: &list [secret]\ntags: *list\n---\n\n[[Same]] [[two/Same|second]] [[javascript:alert(1)]]",
        ),
        "Vault/one/Same.md": strToU8("one"),
        "Vault/two/Same.md": strToU8("two"),
      }),
    ),
  );
  const [source, one, two] = data.pages;
  expect(source.tags).toStrictEqual([]);
  const blocks = JSON.stringify(source.blocks);
  expect(blocks).toContain("[[Same]]");
  expect(blocks).not.toContain(one.id);
  expect(blocks).toContain("#page=" + two.id);
  expect(blocks).toContain("second");
  expect(blocks).not.toContain('"href":"javascript:');
  expect(data.warnings).toHaveLength(2);
});

it("counts synthetic folders and frontmatter tags against the existing limits", async () => {
  await expect(
    prepareNotionImport(file(zipSync({ ["a/".repeat(1000) + "note.md"]: strToU8("body") }))),
  ).rejects.toThrow("1000");
  await expect(
    prepareNotionImport(file(strToU8("---\ntags: [" + "x".repeat(41) + "]\n---\nbody"), "note.md")),
  ).rejects.toThrow("40");
});
