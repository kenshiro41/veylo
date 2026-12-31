import { describe, expect, it } from "vite-plus/test";
import {
  CALLOUT_VARIANT_META,
  CALLOUT_VARIANTS,
  extractDocumentHeadings,
  inferCalloutVariantFromText,
  nextCalloutVariant,
  normalizeCalloutVariant,
} from "@/application/pages/editor-block-models";

describe("callout variant helpers", () => {
  it("normalizes unknown persisted values to info and preserves supported variants", () => {
    for (const variant of CALLOUT_VARIANTS) {
      expect(normalizeCalloutVariant(variant)).toBe(variant);
      expect(CALLOUT_VARIANT_META[variant].label.length).toBeGreaterThan(0);
    }
    expect(normalizeCalloutVariant("unknown")).toBe("info");
    expect(normalizeCalloutVariant(undefined)).toBe("info");
    expect(normalizeCalloutVariant(42)).toBe("info");
  });

  it("cycles deterministically through all four variants", () => {
    expect(nextCalloutVariant("info")).toBe("tip");
    expect(nextCalloutVariant("tip")).toBe("warning");
    expect(nextCalloutVariant("warning")).toBe("danger");
    expect(nextCalloutVariant("danger")).toBe("info");
  });

  it("detects alert callout prefixes case-insensitively and strips only the prefix", () => {
    expect(inferCalloutVariantFromText("[!NOTE] 補足情報")).toStrictEqual({
      variant: "info",
      stripped: "補足情報",
    });
    expect(inferCalloutVariantFromText("[!tip] コツ")).toStrictEqual({
      variant: "tip",
      stripped: "コツ",
    });
    expect(inferCalloutVariantFromText("[!IMPORTANT] 必須手順")).toStrictEqual({
      variant: "warning",
      stripped: "必須手順",
    });
    expect(inferCalloutVariantFromText("[!CAUTION] 破壊的操作")).toStrictEqual({
      variant: "danger",
      stripped: "破壊的操作",
    });
    expect(inferCalloutVariantFromText("通常の引用")).toBeNull();
  });
});

describe("extractDocumentHeadings", () => {
  it("tracks nested headings, skipped levels, inline links, and duplicates without mutating input", () => {
    const blocks = [
      {
        id: "h-top",
        type: "heading",
        props: { level: 2 },
        content: [{ type: "text", text: "概要", styles: {} }],
      },
      {
        id: "empty-heading",
        type: "heading",
        props: { level: 1 },
        content: [{ type: "text", text: "   ", styles: {} }],
      },
      {
        id: "toggle-parent",
        type: "toggleListItem",
        content: "詳細",
        children: [
          {
            id: "h-nested",
            type: "heading",
            props: { level: 4 },
            content: [
              { type: "text", text: "手順 ", styles: {} },
              {
                type: "link",
                href: "https://example.com",
                content: [{ type: "text", text: "リンク", styles: {} }],
              },
            ],
          },
          {
            id: "h-sub",
            type: "heading",
            props: { level: 3 },
            content: "補足",
          },
        ],
      },
      {
        id: "h-dup",
        type: "heading",
        props: { level: 2 },
        content: [{ type: "text", text: "概要", styles: {} }],
      },
      {
        id: "h-root-reset",
        type: "heading",
        props: { level: 1 },
        content: "まとめ",
      },
    ];
    const snapshot = structuredClone(blocks);

    const entries = extractDocumentHeadings(blocks);

    expect(entries).toStrictEqual([
      { id: "h-top", level: 2, text: "概要", depth: 0, duplicateIndex: 0 },
      { id: "h-nested", level: 4, text: "手順 リンク", depth: 1, duplicateIndex: 0 },
      { id: "h-sub", level: 3, text: "補足", depth: 1, duplicateIndex: 0 },
      { id: "h-dup", level: 2, text: "概要", depth: 0, duplicateIndex: 1 },
      { id: "h-root-reset", level: 1, text: "まとめ", depth: 0, duplicateIndex: 0 },
    ]);
    expect(blocks).toStrictEqual(snapshot);
  });

  it("returns an empty array when the document has no valid headings", () => {
    expect(
      extractDocumentHeadings([{ id: "p-1", type: "paragraph", content: "text" }]),
    ).toStrictEqual([]);
    expect(extractDocumentHeadings([])).toStrictEqual([]);
    expect(
      extractDocumentHeadings([
        null,
        "bad",
        { id: "h-no-content", type: "heading", props: { level: 2 }, content: 123 },
      ]),
    ).toStrictEqual([]);
  });

  it("handles malformed heading levels, missing props, and mixed inline arrays", () => {
    const entries = extractDocumentHeadings([
      {
        id: "h-bad-level",
        type: "heading",
        props: { level: 99 },
        content: ["前", null, { type: "other" }, { type: "text", text: "後" }],
      },
      {
        id: "h-no-props",
        type: "heading",
        content: "見出し",
      },
      {
        id: "h-5",
        type: "heading",
        props: { level: 5 },
        content: "H5",
      },
      {
        id: "h-6",
        type: "heading",
        props: { level: 6 },
        content: "H6",
      },
    ]);
    expect(entries).toStrictEqual([
      { id: "h-bad-level", level: 1, text: "前後", depth: 0, duplicateIndex: 0 },
      { id: "h-no-props", level: 1, text: "見出し", depth: 0, duplicateIndex: 0 },
      { id: "h-5", level: 5, text: "H5", depth: 1, duplicateIndex: 0 },
      { id: "h-6", level: 6, text: "H6", depth: 2, duplicateIndex: 0 },
    ]);
  });
});
