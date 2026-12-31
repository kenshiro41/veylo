import type { Item } from "@veylo/core";
import { isRecord } from "@veylo/shared";

export type StandardTemplateId = "meeting-notes" | "spec-doc" | "daily-note" | "checklist";

export type StandardTemplateBlock =
  | { type: "heading"; props: { level: 2 | 3 }; content: string }
  | { type: "paragraph"; content: string }
  | { type: "bulletListItem"; content: string }
  | { type: "numberedListItem"; content: string }
  | { type: "checkListItem"; props: { checked: boolean }; content: string };

export type StandardPageTemplate = {
  id: StandardTemplateId;
  title: string;
  icon: string;
  blocks: readonly StandardTemplateBlock[];
};

const DEFAULT_PAGE_TITLE = "無題のページ";
const DEFAULT_PAGE_ICON = "📄";

export const STANDARD_PAGE_TEMPLATES: readonly StandardPageTemplate[] = [
  {
    id: "meeting-notes",
    title: "議事録",
    icon: "📝",
    blocks: [
      { type: "heading", props: { level: 2 }, content: "概要" },
      { type: "bulletListItem", content: "日時：" },
      { type: "bulletListItem", content: "参加者：" },
      { type: "bulletListItem", content: "目的：" },
      { type: "heading", props: { level: 2 }, content: "議題・メモ" },
      { type: "bulletListItem", content: "" },
      { type: "heading", props: { level: 2 }, content: "決定事項" },
      { type: "bulletListItem", content: "" },
      { type: "heading", props: { level: 2 }, content: "ネクストアクション" },
      { type: "checkListItem", props: { checked: false }, content: "" },
    ],
  },
  {
    id: "spec-doc",
    title: "仕様書",
    icon: "📐",
    blocks: [
      { type: "heading", props: { level: 2 }, content: "背景・目的" },
      { type: "paragraph", content: "" },
      { type: "heading", props: { level: 2 }, content: "要件" },
      { type: "bulletListItem", content: "" },
      { type: "heading", props: { level: 2 }, content: "仕様・設計" },
      { type: "paragraph", content: "" },
      { type: "heading", props: { level: 2 }, content: "確認項目・未決事項" },
      { type: "checkListItem", props: { checked: false }, content: "" },
    ],
  },
  {
    id: "daily-note",
    title: "日報",
    icon: "📅",
    blocks: [
      { type: "heading", props: { level: 2 }, content: "今日やったこと" },
      { type: "checkListItem", props: { checked: false }, content: "" },
      { type: "heading", props: { level: 2 }, content: "気づき・課題" },
      { type: "bulletListItem", content: "" },
      { type: "heading", props: { level: 2 }, content: "明日の予定" },
      { type: "checkListItem", props: { checked: false }, content: "" },
    ],
  },
  {
    id: "checklist",
    title: "チェックリスト",
    icon: "✅",
    blocks: [
      { type: "heading", props: { level: 2 }, content: "やること" },
      { type: "checkListItem", props: { checked: false }, content: "" },
      { type: "checkListItem", props: { checked: false }, content: "" },
      { type: "checkListItem", props: { checked: false }, content: "" },
    ],
  },
];

const TEMPLATE_BY_ID = new Map<string, StandardPageTemplate>(
  STANDARD_PAGE_TEMPLATES.map((template) => [template.id, template]),
);

/** Look up a statically defined standard page template by ID. */
export function findStandardTemplate(id: string): StandardPageTemplate | undefined {
  return TEMPLATE_BY_ID.get(id);
}

function cloneStandardTemplateBlock(block: StandardTemplateBlock): StandardTemplateBlock {
  switch (block.type) {
    case "heading":
      return { ...block, props: { ...block.props } };
    case "checkListItem":
      return { ...block, props: { ...block.props } };
    case "paragraph":
    case "bulletListItem":
    case "numberedListItem":
      return { ...block };
  }
}

/** Return fresh block objects so editor/CRDT mutations never touch static definitions. */
export function cloneStandardTemplateBlocks(
  template: Pick<StandardPageTemplate, "blocks">,
): StandardTemplateBlock[] {
  return template.blocks.map(cloneStandardTemplateBlock);
}

export function isDefaultPageTitle(title: string): boolean {
  return title === "" || title === DEFAULT_PAGE_TITLE;
}

export function isDefaultPageIcon(icon: string): boolean {
  return icon === "" || icon === DEFAULT_PAGE_ICON;
}

/** Compute metadata fields to fill when applying a template without overwriting user edits. */
export function deriveStandardTemplateMetadataChanges(
  current: Pick<Item, "title" | "icon">,
  template: Pick<StandardPageTemplate, "title" | "icon">,
): Partial<Pick<Item, "title" | "icon">> {
  const changes: Partial<Pick<Item, "title" | "icon">> = {};
  if (isDefaultPageTitle(current.title)) changes.title = template.title;
  if (isDefaultPageIcon(current.icon)) changes.icon = template.icon;
  return changes;
}

function isEmptyInlineContent(content: unknown): boolean {
  if (content === undefined || content === "") return true;
  return Array.isArray(content) && content.length === 0;
}

function isEmptyChildren(children: unknown): boolean {
  return children === undefined || (Array.isArray(children) && children.length === 0);
}

/** Check whether an editor document contains no blocks or only a single empty default paragraph. */
export function isBlankEditorBlocks(blocks: readonly unknown[]): boolean {
  if (blocks.length === 0) return true;
  if (blocks.length !== 1) return false;
  const first = blocks[0];
  if (!isRecord(first) || first.type !== "paragraph") return false;
  return isEmptyInlineContent(first.content) && isEmptyChildren(first.children);
}
