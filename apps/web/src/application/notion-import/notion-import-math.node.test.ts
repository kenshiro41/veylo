import { describe, expect, it } from "vite-plus/test";
import { normalizeImportedMathBlocks } from "@/application/notion-import/notion-import-math";

describe("normalizeImportedMathBlocks", () => {
  it("converts single-line and multi-line fenced display math paragraphs into math blocks", () => {
    const blocks = [
      {
        id: "b1",
        type: "paragraph",
        content: [{ type: "text", text: "$$E = mc^2$$", styles: {} }],
      },
      { id: "b2", type: "paragraph", content: [{ type: "text", text: "$$", styles: {} }] },
      { id: "b3", type: "paragraph", content: [{ type: "text", text: "a^2 + b^2", styles: {} }] },
      { id: "b4", type: "paragraph", content: [{ type: "text", text: "= c^2", styles: {} }] },
      { id: "b5", type: "paragraph", content: [{ type: "text", text: "$$", styles: {} }] },
    ];
    expect(normalizeImportedMathBlocks(blocks)).toStrictEqual([
      { id: "b1", type: "math", props: { latex: "E = mc^2" } },
      { id: "b2", type: "math", props: { latex: "a^2 + b^2\n= c^2" } },
    ]);
  });

  it("rewrites inline math in text and table cells while skipping inline code and codeBlock", () => {
    const blocks = [
      {
        id: "p1",
        type: "paragraph",
        content: [
          { type: "text", text: "式 $x^2$ と ", styles: {} },
          { type: "text", text: "$not_math$", styles: { code: true } },
          { type: "text", text: " と $10 の価格", styles: {} },
        ],
      },
      {
        id: "c1",
        type: "codeBlock",
        props: { language: "tex" },
        content: [{ type: "text", text: "$x^2$", styles: {} }],
      },
      {
        id: "t1",
        type: "table",
        content: {
          type: "tableContent",
          rows: [{ cells: [[{ type: "text", text: "値 $y=1$", styles: {} }]] }],
        },
      },
    ];
    expect(normalizeImportedMathBlocks(blocks)).toStrictEqual([
      {
        id: "p1",
        type: "paragraph",
        content: [
          { type: "text", text: "式 ", styles: {} },
          { type: "inlineMath", props: { latex: "x^2" } },
          { type: "text", text: " と ", styles: {} },
          { type: "text", text: "$not_math$", styles: { code: true } },
          { type: "text", text: " と $10 の価格", styles: {} },
        ],
      },
      {
        id: "c1",
        type: "codeBlock",
        props: { language: "tex" },
        content: [{ type: "text", text: "$x^2$", styles: {} }],
      },
      {
        id: "t1",
        type: "table",
        content: {
          type: "tableContent",
          rows: [
            {
              cells: [
                [
                  { type: "text", text: "値 ", styles: {} },
                  { type: "inlineMath", props: { latex: "y=1" } },
                ],
              ],
            },
          ],
        },
      },
    ]);
  });
});
