import { describe, expect, it } from "vite-plus/test";
import { BLOCK_TYPE_DEFINITIONS } from "@/ui/editor/editor-command-catalog";
import {
  filterEditorBlockCommands,
  normalizeCommandQuery,
} from "@/ui/editor/editor-command-filter";

describe("normalizeCommandQuery", () => {
  it("normalizes full-width characters, uppercase, katakana, and extra whitespace", () => {
    expect(normalizeCommandQuery("  Ｈ１  ")).toBe("h1");
    expect(normalizeCommandQuery("テーブル")).toBe("てーぶる");
    expect(normalizeCommandQuery("チェック　リスト")).toBe("ちぇっく りすと");
  });
});

describe("filterEditorBlockCommands", () => {
  it("returns commands grouped in canonical order when query is empty", () => {
    const all = filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "");
    expect(all).toHaveLength(BLOCK_TYPE_DEFINITIONS.length);
    const seenGroups = distinctAdjacentGroups(all);
    expect(seenGroups).toStrictEqual(["基本", "メディア", "高度なブロック"]);
    expect(all.find((item) => item.key === "callout")?.group).toBe("基本");
    expect(all.find((item) => item.key === "page_link")?.group).toBe("基本");
    expect(all.find((item) => item.key === "table_of_contents")?.group).toBe("高度なブロック");
  });

  it("matches Japanese, kana, full-width, English, and Markdown aliases", () => {
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "ｈ１")[0]?.key).toBe("heading");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "ぺーじ")[0]?.key).toBe("page_link");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "[[")[0]?.key).toBe("page_link");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "てーぶる")[0]?.key).toBe("table");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "とぐる").map((i) => i.key)).toContain(
      "toggle_list",
    );
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "todo")[0]?.key).toBe("check_list");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "emoji")[0]?.key).toBe("emoji");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "えもじ")[0]?.key).toBe("emoji");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "ちぇっく")[0]?.key).toBe(
      "check_list",
    );
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "```")[0]?.key).toBe("code_block");
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "コールアウト")[0]?.key).toBe(
      "callout",
    );
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "もくじ")[0]?.key).toBe(
      "table_of_contents",
    );
  });

  it("ranks exact alias matches before prefix and substring matches within each group", () => {
    const h2 = filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "h2");
    expect(h2[0]?.key).toBe("heading_2");
    expect(h2.map((item) => item.key)).toContain("toggle_heading_2");
  });

  it("keeps each group contiguous without duplicates on partial queries", () => {
    for (const query of ["a", "h", "list", "見出し"]) {
      const matches = filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, query);
      const seenGroups = distinctAdjacentGroups(matches);
      expect(seenGroups.length).toBeGreaterThan(0);
      expect(new Set(seenGroups).size).toBe(seenGroups.length);
    }
  });

  it("returns an empty array when nothing matches", () => {
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "存在しないブロック")).toStrictEqual(
      [],
    );
  });
});

function distinctAdjacentGroups(items: Array<{ group: string }>) {
  const seenGroups: string[] = [];
  for (const item of items) {
    if (seenGroups.at(-1) !== item.group) seenGroups.push(item.group);
  }
  return seenGroups;
}
