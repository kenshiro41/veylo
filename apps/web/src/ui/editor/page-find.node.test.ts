import { describe, expect, it } from "vite-plus/test";
import {
  clampMatchIndex,
  clearPageMatchCache,
  computeHighlightWindow,
  findBodyMatches,
  findCachedPageMatches,
  findPageMatches,
  findTextMatches,
  findTitleMatches,
  type ProseMirrorDocLike,
  type ProseMirrorNodeLike,
  splitTitleHighlights,
  stepMatchIndex,
} from "@/ui/editor/page-find";

function textNode(text: string): ProseMirrorNodeLike {
  return {
    isTextblock: false,
    isText: true,
    text,
    forEach() {},
  };
}

function inlineBreakNode(): ProseMirrorNodeLike {
  return {
    isTextblock: false,
    isText: false,
    forEach() {},
  };
}

function textblockNode(children: readonly ProseMirrorNodeLike[]): ProseMirrorNodeLike {
  return {
    isTextblock: true,
    isText: false,
    forEach(callback) {
      let offset = 0;
      for (const [index, child] of children.entries()) {
        callback(child, offset, index);
        offset += child.isText ? (child.text?.length ?? 0) : 1;
      }
    },
  };
}

function mockDoc(
  blocks: readonly { pos: number; node: ProseMirrorNodeLike }[],
): ProseMirrorDocLike {
  return {
    descendants(callback) {
      for (const entry of blocks) {
        callback(entry.node, entry.pos);
      }
    },
  };
}

describe("findTextMatches", () => {
  it("matches ASCII case-insensitively and Japanese substrings without overlap", () => {
    expect(findTextMatches("Veylo veylo VEYLO", "veylo")).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ]);
    expect(findTextMatches("ああああ", "ああ")).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(findTextMatches("暗号化ノートと暗号鍵", "暗号")).toEqual([
      { start: 0, end: 2 },
      { start: 7, end: 9 },
    ]);
  });

  it("handles Unicode characters whose lowercase expands UTF-16 length without out-of-bounds offsets", () => {
    const text = "\u0130stanbul alpha";
    const matches = findTextMatches(text, "alpha");
    expect(matches).toEqual([{ start: 9, end: 14 }]);
    expect(text.slice(matches[0].start, matches[0].end)).toBe("alpha");
  });

  it("returns empty array for empty query or empty text", () => {
    expect(findTextMatches("abc", "")).toEqual([]);
    expect(findTextMatches("", "abc")).toEqual([]);
  });
});

describe("findBodyMatches, findPageMatches, and match caching", () => {
  it("matches strings split across inline formatting nodes within a single textblock", () => {
    // Simulates: **暗号**化ノート (pos=10, contentStart=11)
    const doc = mockDoc([
      {
        pos: 10,
        node: textblockNode([textNode("暗号"), textNode("化ノート")]),
      },
    ]);
    expect(findBodyMatches(doc, "暗号化")).toEqual([{ kind: "body", from: 11, to: 14 }]);
  });

  it("does not merge text across non-text inline leaves like hard breaks", () => {
    const doc = mockDoc([
      {
        pos: 5,
        node: textblockNode([textNode("foo"), inlineBreakNode(), textNode("bar")]),
      },
    ]);
    expect(findBodyMatches(doc, "foobar")).toEqual([]);
    expect(findBodyMatches(doc, "bar")).toEqual([{ kind: "body", from: 10, to: 13 }]);
  });

  it("orders title matches before body matches across multiple blocks", () => {
    const doc = mockDoc([
      { pos: 1, node: textblockNode([textNode("設計メモ")]) },
      { pos: 20, node: textblockNode([textNode("詳細設計")]) },
    ]);
    const matches = findPageMatches("設計レビュー", doc, "設計");
    expect(matches).toEqual([
      { kind: "title", start: 0, end: 2 },
      { kind: "body", from: 2, to: 4 },
      { kind: "body", from: 23, to: 25 },
    ]);
  });

  it("reuses cached matches for identical (title, doc, query) snapshots and invalidates on change or clear", () => {
    clearPageMatchCache();
    let calls = 0;
    const doc: ProseMirrorDocLike = {
      descendants(callback) {
        calls++;
        callback(textblockNode([textNode("キャッシュ検証")]), 1);
      },
    };
    const first = findCachedPageMatches("タイトル", doc, "検証");
    const second = findCachedPageMatches("タイトル", doc, "検証");
    expect(second).toBe(first);
    expect(calls).toBe(1);

    const changedQuery = findCachedPageMatches("タイトル", doc, "キャッシュ");
    expect(changedQuery).not.toBe(first);
    expect(calls).toBe(2);

    clearPageMatchCache();
    findCachedPageMatches("タイトル", doc, "キャッシュ");
    expect(calls).toBe(3);
  });

  it("searches 1,000 blocks quickly without excessive latency", () => {
    const blocks = Array.from({ length: 1000 }, (_, index) => ({
      pos: index * 100 + 1,
      node: textblockNode([
        textNode(`セクション ${index}: ゼロ知識暗号化メモの検索パフォーマンステスト対象テキスト`),
      ]),
    }));
    const doc = mockDoc(blocks);
    const started = performance.now();
    const matches = findPageMatches("長文ドキュメント", doc, "検索パフォーマンス");
    const elapsed = performance.now() - started;
    expect(matches).toHaveLength(1000);
    expect(elapsed).toBeLessThan(200);
  });
});

describe("navigation, highlight windowing, and title highlight splitting", () => {
  it("clamps and wraps match indices cleanly", () => {
    expect(clampMatchIndex(5, 3)).toBe(2);
    expect(clampMatchIndex(-1, 3)).toBe(0);
    expect(clampMatchIndex(2, 0)).toBe(0);

    expect(stepMatchIndex(0, 3, 1)).toBe(1);
    expect(stepMatchIndex(2, 3, 1)).toBe(0);
    expect(stepMatchIndex(0, 3, -1)).toBe(2);
    expect(stepMatchIndex(0, 0, 1)).toBe(0);
  });

  it("centers highlight windows around activeIndex when matches exceed limit", () => {
    expect(computeHighlightWindow(50, 10, 1000)).toEqual({ start: 0, end: 50 });
    expect(computeHighlightWindow(1500, 10, 1000)).toEqual({ start: 0, end: 1000 });
    expect(computeHighlightWindow(1500, 1002, 1000)).toEqual({ start: 500, end: 1500 });
    expect(computeHighlightWindow(2000, 1002, 1000)).toEqual({ start: 502, end: 1502 });
    expect(computeHighlightWindow(0, 0, 1000)).toEqual({ start: 0, end: 0 });
  });

  it("splits title text into plain, match, and active segments", () => {
    const title = "検索テストと検索結果";
    const matches = findTitleMatches(title, "検索");
    expect(splitTitleHighlights(title, matches, matches[1])).toEqual([
      { key: 0, text: "検索", state: "match" },
      { key: 2, text: "テストと", state: "plain" },
      { key: 6, text: "検索", state: "active" },
      { key: 8, text: "結果", state: "plain" },
    ]);
  });
});
