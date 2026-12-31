import { describe, expect, it } from "vite-plus/test";
import {
  cloneStandardTemplateBlocks,
  deriveStandardTemplateMetadataChanges,
  findStandardTemplate,
  isBlankEditorBlocks,
  isDefaultPageIcon,
  isDefaultPageTitle,
  STANDARD_PAGE_TEMPLATES,
} from "@/application/pages/standard-templates";
import { requireValue } from "@veylo/shared";

describe("standard page templates catalog", () => {
  it("defines the core standard templates with unique IDs, titles, icons, and non-empty blocks", () => {
    expect(STANDARD_PAGE_TEMPLATES.map((template) => template.id)).toStrictEqual([
      "meeting-notes",
      "spec-doc",
      "daily-note",
      "checklist",
    ]);
    expect(STANDARD_PAGE_TEMPLATES.map((template) => template.title)).toStrictEqual([
      "議事録",
      "仕様書",
      "日報",
      "チェックリスト",
    ]);
    for (const template of STANDARD_PAGE_TEMPLATES) {
      expect(template.icon.length).toBeGreaterThan(0);
      expect(template.blocks.length).toBeGreaterThanOrEqual(4);
      expect(template.blocks.some((block) => block.type === "heading")).toBe(true);
      expect(template.blocks.some((block) => block.type === "checkListItem")).toBe(true);
      expect(findStandardTemplate(template.id)).toBe(template);
    }
    expect(findStandardTemplate("unknown-template")).toBeUndefined();
  });

  it("deep-clones template blocks and props so mutations do not leak into static definitions", () => {
    const meeting = requireValue(findStandardTemplate("meeting-notes"));
    const cloned = cloneStandardTemplateBlocks(meeting);
    expect(cloned).toStrictEqual([...meeting.blocks]);
    expect(cloned[0]).not.toBe(meeting.blocks[0]);

    const firstHeading = cloned[0];
    const lastChecklist = cloned.at(-1);
    expect(firstHeading.type).toBe("heading");
    expect(lastChecklist?.type).toBe("checkListItem");
    cloned[0] = { type: "heading", props: { level: 3 }, content: "変更後" };
    expect(meeting.blocks[0]).toStrictEqual({
      type: "heading",
      props: { level: 2 },
      content: "概要",
    });
  });

  it.for([
    { title: "無題のページ", expected: true },
    { title: "", expected: true },
    { title: "12月度 定例会議", expected: false },
    { title: " ", expected: false },
  ])("classifies default page title '$title' as $expected", ({ title, expected }) => {
    expect(isDefaultPageTitle(title)).toBe(expected);
  });

  it.for([
    { icon: "📄", expected: true },
    { icon: "", expected: true },
    { icon: "🌿", expected: false },
  ])("classifies default page icon '$icon' as $expected", ({ icon, expected }) => {
    expect(isDefaultPageIcon(icon)).toBe(expected);
  });

  it.for([
    {
      label: "replaces both untitled default title and default icon",
      current: { title: "無題のページ", icon: "📄" },
      template: { title: "議事録", icon: "📝" },
      expected: { title: "議事録", icon: "📝" },
    },
    {
      label: "replaces empty title and empty icon",
      current: { title: "", icon: "" },
      template: { title: "仕様書", icon: "📐" },
      expected: { title: "仕様書", icon: "📐" },
    },
    {
      label: "preserves user-edited title while replacing default icon",
      current: { title: "2026-12-31 設計レビュー", icon: "📄" },
      template: { title: "仕様書", icon: "📐" },
      expected: { icon: "📐" },
    },
    {
      label: "preserves custom icon while replacing default title",
      current: { title: "無題のページ", icon: "🌿" },
      template: { title: "日報", icon: "📅" },
      expected: { title: "日報" },
    },
    {
      label: "preserves both custom title and custom icon",
      current: { title: "カスタムメモ", icon: "💡" },
      template: { title: "チェックリスト", icon: "✅" },
      expected: {},
    },
  ])("$label", ({ current, template, expected }) => {
    expect(deriveStandardTemplateMetadataChanges(current, template)).toStrictEqual(expected);
  });

  it.for([
    { label: "empty array", blocks: [], expected: true },
    {
      label: "single paragraph with empty inline array and empty children",
      blocks: [{ id: "b-1", type: "paragraph", content: [], children: [] }],
      expected: true,
    },
    {
      label: "single paragraph with empty string content",
      blocks: [{ type: "paragraph", content: "" }],
      expected: true,
    },
    {
      label: "single paragraph with omitted content and children",
      blocks: [{ type: "paragraph" }],
      expected: true,
    },
    {
      label: "single paragraph containing text",
      blocks: [{ type: "paragraph", content: [{ type: "text", text: "a", styles: {} }] }],
      expected: false,
    },
    {
      label: "single paragraph containing whitespace text",
      blocks: [{ type: "paragraph", content: [{ type: "text", text: " ", styles: {} }] }],
      expected: false,
    },
    {
      label: "single paragraph containing inline page mention",
      blocks: [
        {
          type: "paragraph",
          content: [{ type: "pageMention", props: { pageId: "id", fallbackTitle: "Page" } }],
        },
      ],
      expected: false,
    },
    {
      label: "single paragraph with nested child block",
      blocks: [
        {
          type: "paragraph",
          content: [],
          children: [{ type: "paragraph", content: [] }],
        },
      ],
      expected: false,
    },
    {
      label: "single empty heading block",
      blocks: [{ type: "heading", props: { level: 2 }, content: [] }],
      expected: false,
    },
    {
      label: "single empty checklist block",
      blocks: [{ type: "checkListItem", props: { checked: false }, content: [] }],
      expected: false,
    },
    {
      label: "single divider block",
      blocks: [{ type: "divider" }],
      expected: false,
    },
    {
      label: "two empty paragraph blocks",
      blocks: [
        { type: "paragraph", content: [] },
        { type: "paragraph", content: [] },
      ],
      expected: false,
    },
    {
      label: "non-record block entry",
      blocks: [null],
      expected: false,
    },
  ])("evaluates isBlankEditorBlocks for $label as $expected", ({ blocks, expected }) => {
    expect(isBlankEditorBlocks(blocks)).toBe(expected);
  });
});
