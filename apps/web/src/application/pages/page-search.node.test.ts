import { expect, it } from "vite-plus/test";
import { matchesPageSearch } from "@/application/pages/page-search.client";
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
  ])
    expect(matchesPageSearch(item, query)).toBe(false);
  for (const query of ["beta", "personal", "link label", "visible sentence", ""])
    expect(matchesPageSearch(item, query)).toBe(true);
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
    "動画.mp4",
  ])
    expect(matchesPageSearch(item, query)).toBe(true);
  for (const query of ["sentencelegacy", "celladjacent", "cellanother", "hidden-image-name"])
    expect(matchesPageSearch(item, query)).toBe(false);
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
    props: { url: "veylo-file:image", name: "hidden-image-name", caption: "画像の説明" },
  },
  { type: "video", props: { url: "veylo-file:video", name: "動画.mp4", showPreview: false } },
];
