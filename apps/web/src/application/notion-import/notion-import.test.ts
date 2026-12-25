import { describe, expect, it } from "vite-plus/test";
import { prepareNotionImport } from "@/application/notion-import/notion-import.client";

describe("prepareNotionImport callout and tableOfContents normalization", () => {
  it("converts [TOC] markers and alert blockquotes while preserving ordinary quotes", async () => {
    const markdown = [
      "# インポート確認",
      "",
      "[TOC]",
      "",
      "> [!WARNING] 暗号鍵を失くさないでください",
      "",
      "> 通常の引用文",
      "",
      "[[_TOC_]]",
    ].join("\n");
    const file = new File([markdown], "guide.md", { type: "text/markdown" });

    const result = await prepareNotionImport(file);

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].blocks).toMatchObject([
      { type: "tableOfContents" },
      {
        type: "callout",
        props: { variant: "warning" },
        content: [{ type: "text", text: "暗号鍵を失くさないでください" }],
      },
      {
        type: "quote",
        content: [{ type: "text", text: "通常の引用文" }],
      },
      { type: "tableOfContents" },
    ]);
  });

  it("normalizes escaped \\[TOC\\] and escaped alert prefixes produced by Markdown exporters", async () => {
    const markdown = ["# エスケープ確認", "", "\\[TOC\\]", "", "> \\[!WARNING\\] 注意本文"].join(
      "\n",
    );
    const file = new File([markdown], "escaped.md", { type: "text/markdown" });

    const result = await prepareNotionImport(file);

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].blocks).toMatchObject([
      { type: "tableOfContents" },
      {
        type: "callout",
        props: { variant: "warning" },
        content: [{ type: "text", text: "注意本文" }],
      },
    ]);
  });

  it("ignores asymmetric TOC brackets and strips alert prefixes inside nested inline links", async () => {
    const markdown = [
      "# 境界ケース",
      "",
      "[TOC]]",
      "",
      "[[TOC]",
      "",
      "> [[!TIP] リンク先](https://example.com) 本文",
    ].join("\n");
    const file = new File([markdown], "edge.md", { type: "text/markdown" });

    const result = await prepareNotionImport(file);

    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].blocks).toMatchObject([
      { type: "paragraph", content: [{ type: "text", text: "[TOC]]" }] },
      { type: "paragraph", content: [{ type: "text", text: "[[TOC]" }] },
      {
        type: "callout",
        props: { variant: "tip" },
        content: [
          {
            type: "link",
            href: "https://example.com",
            content: [{ type: "text", text: "リンク先" }],
          },
          { type: "text", text: " 本文" },
        ],
      },
    ]);
  });
});
