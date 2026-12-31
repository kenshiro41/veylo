import { describe, expect, it } from "vite-plus/test";
import {
  computeActiveHeadingId,
  computeHeadingScrollTop,
  extractOutlineHeadings,
  formatOutlineHeadingLabel,
  outlineEntriesEqual,
} from "@/ui/editor/document-outline";

const resolveSampleMentionTitle = (pageId: string, fallback: string) =>
  pageId === "page-1" ? "最新タイトル" : fallback;

describe("extractOutlineHeadings", () => {
  it("extracts only H1-H3 headings including nested children and excludes H4-H6 and blank headings", () => {
    const blocks = [
      { id: "h1", type: "heading", props: { level: 1 }, content: "第1章" },
      { id: "p1", type: "paragraph", content: "本文" },
      {
        id: "toggle",
        type: "toggleListItem",
        content: "詳細",
        children: [
          { id: "h2", type: "heading", props: { level: 2 }, content: "概要" },
          { id: "h3", type: "heading", props: { level: 3 }, content: "手順" },
          { id: "h4", type: "heading", props: { level: 4 }, content: "対象外H4" },
          { id: "h5", type: "heading", props: { level: 5 }, content: "対象外H5" },
          { id: "h6", type: "heading", props: { level: 6 }, content: "対象外H6" },
        ],
      },
      { id: "h-empty", type: "heading", props: { level: 2 }, content: "   " },
      { id: "h2-dup", type: "heading", props: { level: 2 }, content: "概要" },
    ];

    expect(extractOutlineHeadings(blocks)).toStrictEqual([
      { id: "h1", level: 1, text: "第1章", depth: 0, duplicateIndex: 0 },
      { id: "h2", level: 2, text: "概要", depth: 1, duplicateIndex: 0 },
      { id: "h3", level: 3, text: "手順", depth: 2, duplicateIndex: 0 },
      { id: "h2-dup", level: 2, text: "概要", depth: 1, duplicateIndex: 1 },
    ]);
  });

  it("computes monotonic relative depths when H1 is omitted or levels are skipped", () => {
    const blocks = [
      { id: "a", type: "heading", props: { level: 2 }, content: "セクションA" },
      { id: "b", type: "heading", props: { level: 3 }, content: "小項目" },
      { id: "c", type: "heading", props: { level: 1 }, content: "トップ復帰" },
      { id: "d", type: "heading", props: { level: 3 }, content: "スキップ小項目" },
    ];

    expect(extractOutlineHeadings(blocks).map((entry) => [entry.id, entry.depth])).toStrictEqual([
      ["a", 0],
      ["b", 1],
      ["c", 0],
      ["d", 1],
    ]);
  });

  it("resolves live page mentions and inline math inside headings", () => {
    const blocks = [
      {
        id: "h-rich",
        type: "heading",
        props: { level: 2 },
        content: [
          { type: "text", text: "参照: " },
          {
            type: "pageMention",
            props: { pageId: "page-1", fallbackTitle: "古いタイトル" },
          },
          { type: "text", text: " と " },
          { type: "inlineMath", props: { latex: "E = mc^2" } },
        ],
      },
    ];

    const entries = extractOutlineHeadings(blocks, resolveSampleMentionTitle);
    expect(entries).toStrictEqual([
      {
        id: "h-rich",
        level: 2,
        text: "参照: 最新タイトル と E = mc^2",
        depth: 0,
        duplicateIndex: 0,
      },
    ]);
  });
});

describe("computeActiveHeadingId", () => {
  const positions = [
    { id: "h1", top: 180 },
    { id: "h2", top: 620 },
    { id: "h3", top: 1120 },
  ];

  it("returns null for empty headings", () => {
    expect(computeActiveHeadingId([], { activationLine: 80 })).toBeNull();
  });

  it("falls back to the first heading when scrolled above all headings", () => {
    expect(computeActiveHeadingId(positions, { activationLine: 80 })).toBe("h1");
  });

  it("selects the last heading at or above the activation line", () => {
    const scrolled = [
      { id: "h1", top: -420 },
      { id: "h2", top: 20 },
      { id: "h3", top: 520 },
    ];
    expect(computeActiveHeadingId(scrolled, { activationLine: 80 })).toBe("h2");
  });

  it("promotes the last visible heading when scrolled to the bottom of the document", () => {
    const nearBottom = [
      { id: "h1", top: -600 },
      { id: "h2", top: -120 },
      { id: "h3", top: 420 },
    ];
    expect(
      computeActiveHeadingId(nearBottom, {
        activationLine: 80,
        viewportBottom: 900,
        atBottom: true,
      }),
    ).toBe("h3");
  });
});

describe("computeHeadingScrollTop and helpers", () => {
  it("subtracts sticky header offset and clamps to zero", () => {
    expect(
      computeHeadingScrollTop({ elementTop: 500, scrollY: 120, stickyOffset: 48, padding: 16 }),
    ).toBe(556);
    expect(
      computeHeadingScrollTop({ elementTop: 20, scrollY: 0, stickyOffset: 48, padding: 16 }),
    ).toBe(0);
  });

  it("compares outline snapshots and formats duplicate aria labels", () => {
    const base = [
      { id: "h1", level: 1 as const, text: "概要", depth: 0, duplicateIndex: 0 },
      { id: "h2", level: 2 as const, text: "概要", depth: 1, duplicateIndex: 1 },
    ];
    expect(outlineEntriesEqual(base, [...base])).toBe(true);
    expect(outlineEntriesEqual(base, [base[0], { ...base[1], text: "変更後" }])).toBe(false);
    expect(formatOutlineHeadingLabel(base[0])).toBe("概要（見出し1）");
    expect(formatOutlineHeadingLabel(base[1])).toBe("概要（見出し2・2）");
  });
});
