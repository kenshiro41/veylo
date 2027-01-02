import { expect, it } from "vite-plus/test";
import {
  buildPageTitleLookup,
  matchesPageSearch,
  PageSearchIndex,
} from "@/application/pages/page-search.client";
import { createItem } from "@veylo/core";

it("matches titles, tags and literal body text without indexing block metadata", () => {
  const item = {
    ...createItem(),
    title: "Beta",
    tags: ["personal"],
    blocks: [
      {
        id: "internal-block-id",
        type: "paragraph",
        props: { textColor: "red" },
        content: [
          { type: "text", text: "Visible sentence", styles: { bold: true } },
          { type: "link", href: "https://hidden-destination.example", content: "link label" },
        ],
      },
    ],
  };
  for (const query of [
    "type",
    "content",
    "paragraph",
    "styles",
    "bold",
    "red",
    "internal-block-id",
    "hidden-destination",
  ]) {
    expect(matchesPageSearch(item, query)).toBe(false);
  }
  for (const query of ["beta", "personal", "link label", "visible sentence", ""]) {
    expect(matchesPageSearch(item, query)).toBe(true);
  }
  expect(
    matchesPageSearch(
      { ...item, blocks: [{ type: "paragraph", content: "type content" }] },
      "type content",
    ),
  ).toBe(true);
});

it("matches visible phrases across formatting, links, nested blocks and table cells", () => {
  const item = { ...createItem(), blocks: searchSample };
  for (const query of [
    "hello world and a link",
    'with "quotes"',
    "c:\\notes",
    "nested sentence",
    "legacy cell",
    "modern cell",
    "添付資料.pdf",
    "説明文",
    "画像の説明",
    "画像の代替テキスト",
    "動画の説明",
  ]) {
    expect(matchesPageSearch(item, query)).toBe(true);
  }
  for (const query of [
    "sentencelegacy",
    "celladjacent",
    "cellanother",
    "hidden-image-name",
    "動画.mp4",
  ]) {
    expect(matchesPageSearch(item, query)).toBe(false);
  }
});

const searchSample = [
  {
    type: "paragraph",
    content: [
      { type: "text", text: "Hello ", styles: {} },
      { type: "text", text: "world", styles: { bold: true } },
      {
        type: "link",
        href: "https://example.com",
        content: [
          { type: "text", text: " and a ", styles: {} },
          { type: "text", text: "link", styles: { italic: true } },
        ],
      },
      { type: "text", text: ' with "quotes" and C:\\notes', styles: {} },
    ],
    children: [{ type: "bulletListItem", content: "Nested sentence" }],
  },
  {
    type: "table",
    content: {
      type: "tableContent",
      rows: [
        {
          cells: [
            [
              { type: "text", text: "Legacy ", styles: {} },
              { type: "text", text: "cell", styles: { italic: true } },
            ],
            "Adjacent cell",
          ],
        },
      ],
    },
  },
  {
    type: "table",
    content: {
      type: "tableContent",
      rows: [
        {
          cells: [
            { type: "tableCell", content: "Modern cell" },
            { type: "tableCell", content: "Another cell" },
          ],
        },
      ],
    },
  },
  {
    type: "file",
    props: { url: "veylo-file:attachment", name: "添付資料.pdf", caption: "説明文" },
  },
  {
    type: "image",
    props: {
      url: "veylo-file:image",
      name: "hidden-image-name",
      alt: "画像の代替テキスト",
      caption: "画像の説明",
    },
  },
  {
    type: "video",
    props: { url: "veylo-file:video", name: "動画.mp4", caption: "動画の説明", showPreview: false },
  },
];

it("caches search text by Item identity and invalidates on update, delete, prune, and clear", () => {
  const index = new PageSearchIndex();
  const a = {
    ...createItem(),
    title: "Alpha",
    tags: ["tag-a"],
    blocks: searchSample,
  };
  const b = {
    ...createItem(),
    title: "Beta",
    tags: ["tag-b"],
    blocks: [{ type: "paragraph", content: "Second body" }],
  };

  expect(index.matches(a, "")).toBe(true);
  expect(index.size).toBe(0);

  for (const query of ["alpha", "tag-a", "添付資料.pdf", "画像の説明", "nested sentence"]) {
    expect(index.matches(a, query)).toBe(matchesPageSearch(a, query));
  }
  expect(index.matches(a, "hidden-image-name")).toBe(false);
  expect(index.matches(a, "unknown")).toBe(false);
  expect(index.size).toBe(1);

  expect(index.matches(b, "second body")).toBe(true);
  expect(index.size).toBe(2);

  // Same Item reference keeps existing cache entry; updated Item reference recomputes
  const updatedA = {
    ...a,
    title: "Alpha Renamed",
    tags: ["tag-updated"],
    blocks: [{ type: "paragraph", content: "Refreshed body content" }],
  };
  expect(index.matches(updatedA, "refreshed body")).toBe(true);
  expect(index.matches(updatedA, "tag-updated")).toBe(true);
  expect(index.matches(updatedA, "nested sentence")).toBe(false);
  expect(index.size).toBe(2);

  index.delete(a.id);
  expect(index.size).toBe(1);
  expect(index.matches(b, "beta")).toBe(true);
  expect(index.matches(updatedA, "alpha")).toBe(true);
  expect(index.size).toBe(2);

  index.prune(new Set([b.id]));
  expect(index.size).toBe(1);

  index.clear();
  expect(index.size).toBe(0);
});

it("indexes pageMention nodes using live page titles and invalidates when target page is renamed", () => {
  const index = new PageSearchIndex();
  const target = { ...createItem(), title: "初期タイトル" };
  let reads = 0;
  const source = {
    ...createItem(),
    title: "参照元",
    get blocks() {
      reads++;
      return [
        {
          type: "paragraph",
          content: [
            {
              type: "pageMention",
              props: { pageId: target.id, fallbackTitle: "古いフォールバック" },
            },
          ],
        },
      ];
    },
  };

  const initialLookup = buildPageTitleLookup([source, target]);
  expect(index.matches(source, "初期タイトル", initialLookup)).toBe(true);
  expect(index.matches(source, "古いフォールバック", initialLookup)).toBe(false);

  const edited = { ...target, blocks: [{ type: "paragraph", content: "edited" }] };
  const editedLookup = buildPageTitleLookup([source, edited]);
  expect(index.matches(source, "初期タイトル", editedLookup)).toBe(true);
  expect(reads).toBe(1);
  expect(index.matches(edited, "edited", editedLookup)).toBe(true);

  const renamedTarget = { ...target, title: "改名後のタイトル" };
  const renamedLookup = buildPageTitleLookup([source, renamedTarget]);
  expect(index.matches(source, "改名後のタイトル", renamedLookup)).toBe(true);
  expect(index.matches(source, "初期タイトル", renamedLookup)).toBe(false);

  // Without a live page in lookup (deleted), falls back to fallbackTitle.
  const deletedLookup = buildPageTitleLookup([source]);
  expect(index.matches(source, "古いフォールバック", deletedLookup)).toBe(true);
});
