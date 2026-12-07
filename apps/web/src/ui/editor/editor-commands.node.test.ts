import { describe, expect, it } from "vite-plus/test";
import {
  BLOCK_TYPE_DEFINITIONS,
  filterEditorBlockCommands,
  normalizeCommandQuery,
} from "@/ui/editor/editor-command-catalog";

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
    expect(all.length).toBe(BLOCK_TYPE_DEFINITIONS.length);
    expect(all.slice(0, 10).every((item) => item.group === "基本")).toBe(true);
    expect(all.slice(10, 14).every((item) => item.group === "メディア")).toBe(true);
    expect(all.slice(14).every((item) => item.group === "高度なブロック")).toBe(true);
  });

  it("matches Japanese, kana, full-width, English, and Markdown aliases", () => {
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "ｈ１")[0]?.key).toBe("heading");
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
  });

  it("ranks exact alias matches before prefix and substring matches within each group", () => {
    const h2 = filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "h2");
    expect(h2[0]?.key).toBe("heading_2");
    expect(h2.map((item) => item.key)).toContain("toggle_heading_2");
  });

  it("keeps each group contiguous without duplicates on partial queries", () => {
    for (const query of ["a", "h", "list", "見出し"]) {
      const matches = filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, query);
      const seenGroups: string[] = [];
      for (const item of matches) {
        if (seenGroups.at(-1) !== item.group) seenGroups.push(item.group);
      }
      expect(seenGroups.length).toBeGreaterThan(0);
      expect(new Set(seenGroups).size).toBe(seenGroups.length);
    }
  });

  it("returns an empty array when nothing matches", () => {
    expect(filterEditorBlockCommands(BLOCK_TYPE_DEFINITIONS, "存在しないブロック")).toEqual([]);
  });
});
