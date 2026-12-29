import { expect, it } from "vite-plus/test";
import { createItem } from "@veylo/core";
import { pageMarkdown } from "./page-markdown";

it("keeps a single named page, nested lists, tables and fenced code portable", () => {
  const parent = createItem();
  const page = createItem(parent.id);
  page.title = parent.title = "同名のページ";
  const long = "日本語の長文".repeat(10000);
  page.blocks = [
    { type: "math", props: { latex: "x^2" } },
    { type: "paragraph", content: [{ type: "inlineMath", props: { latex: "y^2" } }] },
    { type: "heading", props: { level: 2 }, content: long },
    {
      type: "numberedListItem",
      content: "親",
      children: [{ type: "checkListItem", props: { checked: true }, content: "子" }],
    },
    {
      type: "table",
      content: { rows: [{ cells: [["列"], ["値"]] }, { cells: [{ content: "a|b" }, ["2"]] }] },
    },
    { type: "codeBlock", props: { language: "js" }, content: [{ text: "```\n<script>" }] },
    {
      type: "paragraph",
      content: [{ type: "pageMention", props: { pageId: parent.id, fallbackTitle: "参照" } }],
    },
  ];
  const vault = crypto.randomUUID();
  const { markdown, name } = pageMarkdown(page, vault);
  expect(markdown).toContain("```latex\nx^2\n```\n\ny^2");
  expect(name).not.toBe(pageMarkdown(parent, vault).name);
  expect(markdown).toContain("## " + long);
  expect(markdown).toContain("1. 親\n\n    - [x] 子");
  expect(markdown).toContain("| --- | --- |\n| a\\|b | 2 |");
  expect(markdown).toContain("````js\n```\n<script>\n````");
  expect(markdown).toContain("[参照](#page=" + parent.id + ")");
});

it("neutralizes markup and unsafe links and assigns unique relative paths", () => {
  const page = createItem();
  page.title = "../../危険";
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  page.blocks = [
    {
      type: "paragraph",
      content: [
        { type: "link", href: "javascript:alert(1)", content: "<img>" },
        { type: "link", href: "https://example.com", content: "外部" },
        { type: "link", href: "#file=" + ids[0], content: "同じ添付" },
        { type: "text", text: "![x](file:///bad)" },
      ],
    },
    ...ids.map((id) => ({
      type: "file",
      props: { url: "veylo-file:" + id, name: "../危険.html" },
    })),
  ];
  const { markdown, files, name, reduced } = pageMarkdown(page, crypto.randomUUID());
  expect(reduced).toBe(true);
  expect(name).not.toContain("/");
  expect(markdown).not.toMatch(/javascript:|<img>|!\[x\]/u);
  expect(markdown).toContain("[外部](<https://example.com/>)");
  expect(new Set(files.values()).size).toBe(2);
  for (const path of files.values()) {
    expect(path).toMatch(/^assets\/\d+-[^/]+\.bin$/u);
    expect(markdown).toContain("(" + path + ")");
  }
});

const file = () => ({ type: "file", props: { url: "veylo-file:" + crypto.randomUUID() } });

it("bounds unique attachments before any retrieval and rejects broken local references", () => {
  const page = createItem();
  const vault = crypto.randomUUID();
  page.blocks = Array.from({ length: 256 }, file);
  expect(pageMarkdown(page, vault).files.size).toBe(256);
  page.blocks.push(file());
  expect(() => pageMarkdown(page, vault)).toThrow(RangeError);
  page.blocks = [
    { type: "paragraph", content: [{ type: "link", href: "#file=broken", content: "資料" }] },
  ];
  expect(() => pageMarkdown(page, vault)).toThrow("添付参照");
});

it("preserves media captions and flags omitted blocks without fetching external media", () => {
  const page = createItem();
  page.title = "";
  const id = crypto.randomUUID();
  page.blocks = [
    { type: "tableOfContents" },
    { type: "bulletListItem", content: "項目" },
    { type: "callout", content: "注意" },
    { type: "divider" },
    { type: "image", props: { url: "veylo-file:" + id, name: "図.png", caption: "説明" } },
    { type: "checkListItem", props: { checked: false }, content: "未完了" },
  ];
  const { markdown, reduced } = pageMarkdown(page, crypto.randomUUID());
  expect(reduced).toBe(true);
  expect(markdown).toContain("# 無題のページ");
  expect(markdown).toContain("- 項目\n\n> 注意\n\n---");
  expect(markdown).toContain("![図.png](assets/1-図.png)\n\n説明");
  expect(markdown).toContain("- [ ] 未完了");
  page.blocks = [{ type: "image", props: { url: "https://example.com/tracker.png" } }];
  expect(() => pageMarkdown(page, crypto.randomUUID())).toThrow("添付を変換");
});

it("exports a member mention as a label without exposing workspace or account identifiers", () => {
  const page = createItem();
  const vault = crypto.randomUUID();
  const user = crypto.randomUUID();
  page.blocks = [
    {
      type: "paragraph",
      content: [
        {
          type: "pageMention",
          props: { pageId: "member:" + vault + ":" + user, fallbackTitle: "@メンバー" },
        },
      ],
    },
  ];
  const { markdown, reduced } = pageMarkdown(page, vault);
  expect(markdown).toContain("@メンバー");
  expect(markdown).not.toContain(vault);
  expect(markdown).not.toContain(user);
  expect(reduced).toBe(true);
});
