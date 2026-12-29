import { describe, expect, it, vi } from "vite-plus/test";
import {
  applyTitleReplace,
  deriveSearchSnapshot,
  executeReplaceAll,
  executeReplaceCurrent,
} from "@/ui/editor/document-replace";
import {
  classifyHtmlPasteSource,
  hasMarkdownSyntax,
  hasRichHtmlStructure,
  sanitizePastedMarkdown,
} from "@/ui/editor/editor-paste";
import type { ProseMirrorDocLike } from "@/ui/editor/page-find";

const BASE_URL = "https://veylo.example/ws-1/pages/page-1";

describe("classifyHtmlPasteSource", () => {
  it.for([
    [
      "word",
      '<html xmlns:w="urn:schemas-microsoft-com:office:word"><p class="MsoNormal">Hello</p></html>',
    ],
    ["word", '<meta name=ProgId content=Word.Document><p style="mso-list:l0 level1">Item</p>'],
    ["google-docs", '<b id="docs-internal-guid-1234" style="font-weight:normal;"><p>Docs</p></b>'],
    ["html", "<div><p>Plain web page</p></div>"],
  ] as const)("detects %s HTML paste sources", ([expected, html]) => {
    expect(classifyHtmlPasteSource(html)).toBe(expected);
  });
});

describe("hasMarkdownSyntax and hasRichHtmlStructure", () => {
  it.for([
    ["# Heading\n\nBody", true],
    ["- item 1\n- item 2", true],
    ["1. first\n2. second", true],
    ["- [x] done", true],
    ["> quoted line", true],
    ["**bold** text", true],
    ["`inlineCode`", true],
    ["```ts\nconst x = 1;\n```", true],
    ["[Veylo](https://veylo.example)", true],
    ["| A | B |\n| --- | --- |\n| 1 | 2 |", true],
    ["plain_identifier_name", false],
    ["just plain text\nsecond line", false],
    ["   ", false],
  ] as const)("detects Markdown syntax accurately for %j", ([input, expected]) => {
    expect(hasMarkdownSyntax(input)).toBe(expected);
  });

  it("distinguishes semantic rich HTML from bare span wrappers", () => {
    expect(hasRichHtmlStructure("<p><strong>Bold</strong></p>")).toBe(true);
    expect(hasRichHtmlStructure("<div><span># Heading</span></div>")).toBe(false);
  });
});

describe("sanitizePastedMarkdown", () => {
  it("converts external Markdown images into inert links so pasting does not auto-fetch external media", () => {
    const input =
      "See ![diagram](https://cdn.example/diagram.png) and ![](https://cdn.example/raw.png)";
    const sanitized = sanitizePastedMarkdown(input, BASE_URL);
    expect(sanitized).toBe(
      "See [diagram](https://cdn.example/diagram.png) and [https://cdn.example/raw.png](https://cdn.example/raw.png)",
    );
  });

  it("strips unsafe link and image schemes while preserving label text and safe links", () => {
    const input = [
      "[xss](javascript:alert(1))",
      "[data](data:text/html,<script>alert(1)</script>)",
      "[local](file:///etc/passwd)",
      "![evil](javascript:alert(2))",
      "[safe](https://example.com/docs)",
      "[mail](mailto:user@example.com)",
    ].join(" ");
    const sanitized = sanitizePastedMarkdown(input, BASE_URL);
    expect(sanitized).toBe(
      "xss data local evil [safe](https://example.com/docs) [mail](mailto:user@example.com)",
    );
  });
});

describe("document-replace pure logic", () => {
  const sampleDoc: ProseMirrorDocLike = {
    descendants(cb) {
      cb(
        {
          isTextblock: true,
          isText: false,
          forEach(childCb) {
            childCb({ isTextblock: false, isText: true, text: "foo bar ", forEach() {} }, 0, 0);
            childCb(
              {
                isTextblock: false,
                isText: false,
                type: { name: "pageMention" },
                attrs: { pageId: "p1", fallbackTitle: "foo" },
                forEach() {},
              },
              8,
              1,
            );
          },
        },
        0,
      );
    },
  };

  it("replaces title and body matches individually and in bulk while skipping pageMention atoms and readOnly", () => {
    expect(applyTitleReplace("a\nb foo", [{ kind: "title", start: 4, end: 7 }], "x\ny")).toBe(
      "a\nb x y",
    );

    const onCommitTitle = vi.fn();
    const replaceRange = vi.fn(() => true);
    const replaceAllRanges = vi.fn(
      (ranges: readonly { from: number; to: number }[]) => ranges.length,
    );
    const derivedTitle = deriveSearchSnapshot({
      title: "foo title",
      readOnly: false,
      onCommitTitle,
      open: true,
      replaceOpenFlag: true,
      query: "foo",
      rawIndex: 0,
      doc: sampleDoc,
      replaceTarget: { replaceRange, replaceAllRanges },
      resolveMentionTitle: (_id, fallback) => fallback,
    });
    expect(derivedTitle.canReplaceCurrent).toBe(true);
    expect(derivedTitle.replaceableBodyMatches).toHaveLength(1);
    expect(
      executeReplaceCurrent({
        derived: derivedTitle,
        title: "foo title",
        replacement: "baz",
        onCommitTitle,
        replaceTarget: { replaceRange, replaceAllRanges },
      }),
    ).toBe(true);
    expect(onCommitTitle).toHaveBeenCalledWith("baz title");

    // Body text match at index 1 is replaceable; pageMention atom at index 2 is NOT replaceable.
    const derivedBody = deriveSearchSnapshot({
      title: "foo title",
      readOnly: false,
      onCommitTitle,
      open: true,
      replaceOpenFlag: true,
      query: "foo",
      rawIndex: 1,
      doc: sampleDoc,
      replaceTarget: { replaceRange, replaceAllRanges },
      resolveMentionTitle: (_id, fallback) => fallback,
    });
    expect(
      executeReplaceCurrent({
        derived: derivedBody,
        title: "foo title",
        replacement: "baz",
        onCommitTitle,
        replaceTarget: { replaceRange, replaceAllRanges },
      }),
    ).toBe(true);
    expect(replaceRange).toHaveBeenCalledWith(1, 4, "baz");

    const derivedMention = deriveSearchSnapshot({
      title: "foo title",
      readOnly: false,
      onCommitTitle,
      open: true,
      replaceOpenFlag: true,
      query: "foo",
      rawIndex: 2,
      doc: sampleDoc,
      replaceTarget: { replaceRange, replaceAllRanges },
      resolveMentionTitle: (_id, fallback) => fallback,
    });
    expect(derivedMention.canReplaceCurrent).toBe(false);
    expect(
      executeReplaceCurrent({
        derived: derivedMention,
        title: "foo title",
        replacement: "baz",
        onCommitTitle,
        replaceTarget: { replaceRange, replaceAllRanges },
      }),
    ).toBe(false);

    expect(
      executeReplaceAll({
        derived: derivedTitle,
        title: "foo title",
        replacement: "baz",
        onCommitTitle,
        replaceTarget: { replaceRange, replaceAllRanges },
      }),
    ).toBe(2);

    const readOnlySnapshot = deriveSearchSnapshot({
      title: "foo title",
      readOnly: true,
      onCommitTitle,
      open: true,
      replaceOpenFlag: true,
      query: "foo",
      rawIndex: 0,
      doc: sampleDoc,
      replaceTarget: { replaceRange, replaceAllRanges },
      resolveMentionTitle: (_id, fallback) => fallback,
    });
    expect(readOnlySnapshot.canReplace).toBe(false);
    expect(
      executeReplaceAll({
        derived: readOnlySnapshot,
        title: "foo title",
        replacement: "baz",
        onCommitTitle,
        replaceTarget: { replaceRange, replaceAllRanges },
      }),
    ).toBe(0);
  });
});
